/**
 * B10: the mirror. Stored Stream events (the inbox) are turned into rows of chat_messages and
 * chat_read_state. Real PostgreSQL, real friendship and conversation code. Events are shaped like
 * the ones the real Stream app produced on 12 Dec (see inbox-events.spec.ts). Skipped unless
 * TEST_DATABASE_URL is set. A real event from Stream itself needs a public URL (staging, P4).
 */
import 'reflect-metadata';
import '../db-tests/test-jwt-secret';
import { test, describe, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DataSource } from 'typeorm';
import { AuthService } from '../auth/auth.service';
import { ConnectionsService } from '../connections/connections.service';
import { createTestDatabase, skipWithoutDatabase as skip } from '../db-tests/test-db';
import { Connection } from '../entities/connection.entity';
import { ConnectionRequest } from '../entities/connection-request.entity';
import { User } from '../entities/user.entity';
import { QUIET_SYNC, startChatApp, TEST_API_SECRET } from './chat-test-app';
import { ConversationsService } from './conversations.service';
import { InboxProcessorOptions, InboxProcessorService } from './inbox-processor.service';

/** A time with microseconds, increasing with n, so tests control "older" and "newer". */
const t = (n: number) => `2026-12-12T10:00:00.${String(n).padStart(6, '0')}Z`;
const OFF: InboxProcessorOptions = { intervalMs: 0, retryBaseMs: 0, kickOnReceive: false };

describe('the mirror: inbox to chat_messages and chat_read_state (real PostgreSQL)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let ds: DataSource;
  let app: NestExpressApplication;
  let base: string;
  let processor: InboxProcessorService;
  let conv: string;
  let alice: string;
  let bob: string;
  let carol: string;
  let seq = 0;

  before(async () => {
    db = await createTestDatabase();
    ds = db.ds;
    await ds.runMigrations();
  });
  after(async () => {
    await app?.close();
    await db?.drop();
  });

  async function boot(opts: InboxProcessorOptions = OFF) {
    await app?.close();
    ({ app, base } = await startChatApp(ds, undefined, QUIET_SYNC, opts));
    processor = app.get(InboxProcessorService);
  }

  beforeEach(async () => {
    await ds.query('TRUNCATE chat_webhook_inbox, chat_messages, chat_read_state, chat_conversations, chat_provider_users RESTART IDENTITY CASCADE');
    await boot();
    const auth = app.get(AuthService);
    const friends = new ConnectionsService(ds.getRepository(Connection), ds.getRepository(User), ds.getRepository(ConnectionRequest));
    const reg = async (name: string) => {
      const r = await auth.register({ name, email: `mirror-${name}-${++seq}-${Date.now()}@test.local`, password: 'password123' });
      return { id: r.user.id, code: r.user.connectionCode };
    };
    const [a, b, c] = [await reg('Alice'), await reg('Bob'), await reg('Carol')];
    await friends.createConnection(a.id, b.code);
    alice = a.id;
    bob = b.id;
    carol = c.id;
    conv = (await app.get(ConversationsService).getOrCreate(alice, bob)).id;
  });

  // ── helpers ────────────────────────────────────────────────────────────────
  const msgBody = (type: string, over: { id?: string; text?: string; created?: number; updated?: number; deleted?: number; sender?: string; conv?: string; extra?: object } = {}) => {
    const created = over.created ?? 1;
    const message: Record<string, unknown> = {
      id: over.id ?? 'm1',
      type: type === 'message.deleted' ? 'deleted' : 'regular',
      text: over.text ?? 'hello',
      created_at: t(created),
      updated_at: t(over.updated ?? created),
      user: { id: over.sender ?? alice },
      ...(over.deleted !== undefined ? { deleted_at: t(over.deleted) } : {}),
      ...over.extra,
    };
    const cid = over.conv ?? conv;
    return JSON.stringify({ type, created_at: t(over.updated ?? over.deleted ?? created), cid: `consnow_dm:${cid}`, channel_id: cid, message });
  };
  const readBody = (user: string, at: number, last = 'm1', c = conv) =>
    JSON.stringify({ type: 'message.read', created_at: t(at), cid: `consnow_dm:${c}`, channel_id: c, user: { id: user }, last_read_message_id: last });
  const put = async (type: string, body: string) => {
    const eventId = `sha256:${createHash('sha256').update(body + Math.random()).digest('hex')}`;
    await ds.query(`INSERT INTO chat_webhook_inbox (provider, event_id, event_type, payload) VALUES ('stream', $1, $2, $3)`, [eventId, type, body]);
  };
  const messages = () =>
    ds.query(`SELECT provider_message_id AS id, text, sender_id, deleted_at IS NOT NULL AS deleted,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS created,
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS updated
              FROM chat_messages ORDER BY provider_message_id`);
  const reads = () => ds.query(`SELECT user_id, last_read_message_id AS last, to_char(last_read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS at FROM chat_read_state ORDER BY user_id`);
  const inbox = () => ds.query(`SELECT id, status, attempts, last_error FROM chat_webhook_inbox ORDER BY id`);
  const statusCounts = async () => Object.fromEntries((await ds.query(`SELECT status, count(*)::int AS n FROM chat_webhook_inbox GROUP BY status`)).map((r: any) => [r.status, r.n]));

  describe('messages', () => {
    test('a new message is mirrored with its sender and exact microsecond times', async () => {
      await put('message.new', msgBody('message.new', { text: 'hi Bob', created: 123456 }));
      const result = await processor.drain();
      assert.equal(result.mirrored, 1);
      assert.deepEqual(await messages(), [{ id: 'm1', text: 'hi Bob', sender_id: alice, deleted: false, created: '2026-12-12T10:00:00.123456', updated: '2026-12-12T10:00:00.123456' }]);
      assert.equal((await inbox())[0].status, 'done');
    });

    test('an edit changes the text and updated_at, not created_at', async () => {
      await put('message.new', msgBody('message.new', { created: 10 }));
      await put('message.updated', msgBody('message.updated', { created: 10, updated: 20, text: 'edited' }));
      await processor.drain();
      assert.deepEqual((await messages())[0], { id: 'm1', text: 'edited', sender_id: alice, deleted: false, created: '2026-12-12T10:00:00.000010', updated: '2026-12-12T10:00:00.000020' });
    });

    test('an edit that arrives BEFORE the message creates it, and the late "new" does not undo the edit', async () => {
      await put('message.updated', msgBody('message.updated', { created: 10, updated: 20, text: 'edited' }));
      await put('message.new', msgBody('message.new', { created: 10, text: 'original' }));
      await processor.drain();
      const [m] = await messages();
      assert.equal(m.text, 'edited');
      assert.equal(m.created, '2026-12-12T10:00:00.000010');
      assert.equal(m.updated, '2026-12-12T10:00:00.000020');
    });

    test('an older edit never replaces a newer one', async () => {
      await put('message.updated', msgBody('message.updated', { created: 10, updated: 30, text: 'third' }));
      await put('message.updated', msgBody('message.updated', { created: 10, updated: 20, text: 'second' }));
      await processor.drain();
      assert.equal((await messages())[0].text, 'third');
    });

    test('the same event twice changes nothing the second time', async () => {
      const body = msgBody('message.new');
      await put('message.new', body);
      await put('message.new', body);
      await processor.drain();
      assert.equal((await messages()).length, 1);
    });
  });

  describe('deletions', () => {
    test('a delete clears the text and marks the time', async () => {
      await put('message.new', msgBody('message.new', { created: 10 }));
      await put('message.deleted', msgBody('message.deleted', { created: 10, deleted: 40 }));
      await processor.drain();
      const [m] = await messages();
      assert.equal(m.text, null);
      assert.equal(m.deleted, true);
    });

    test('a delete is never undone by an older "new" or "updated" that arrives later', async () => {
      await put('message.deleted', msgBody('message.deleted', { created: 10, deleted: 40 }));
      await put('message.new', msgBody('message.new', { created: 10 }));
      await put('message.updated', msgBody('message.updated', { created: 10, updated: 20, text: 'zombie' }));
      await processor.drain();
      const [m] = await messages();
      assert.equal(m.text, null);
      assert.equal(m.deleted, true);
      assert.equal((await messages()).length, 1);
    });

    test('an edit that is NEWER than the deletion event still does not bring the message back', async () => {
      await put('message.deleted', msgBody('message.deleted', { created: 10, deleted: 40 }));
      await put('message.updated', msgBody('message.updated', { created: 10, updated: 50, text: 'back from the dead' }));
      await processor.drain();
      assert.equal((await messages())[0].text, null);
    });

    test('deleting twice is fine', async () => {
      await put('message.deleted', msgBody('message.deleted', { created: 10, deleted: 40 }));
      await put('message.deleted', msgBody('message.deleted', { created: 10, deleted: 45 }));
      await processor.drain();
      assert.equal((await messages()).length, 1);
      assert.deepEqual(await statusCounts(), { done: 2 });
    });
  });

  describe('read marks', () => {
    test('the read cursor is saved, and only ever moves forward', async () => {
      await put('message.read', readBody(bob, 50, 'm5'));
      await put('message.read', readBody(bob, 30, 'm3')); // older, arrives later
      await processor.drain();
      assert.deepEqual(await reads(), [{ user_id: bob, last: 'm5', at: '2026-12-12T10:00:00.000050' }]);
      await put('message.read', readBody(bob, 60, 'm6'));
      await processor.drain();
      assert.equal((await reads())[0].last, 'm6');
    });

    test('a read can arrive before its message (no link between them)', async () => {
      await put('message.read', readBody(bob, 50, 'not-yet-here'));
      await processor.drain();
      assert.equal((await reads())[0].last, 'not-yet-here');
      assert.equal((await messages()).length, 0);
    });

    test('notification.mark_read is mirrored too, and each person has their own cursor', async () => {
      await put('notification.mark_read', readBody(bob, 50, 'm5').replace('message.read', 'notification.mark_read'));
      await put('message.read', readBody(alice, 40, 'm4'));
      await processor.drain();
      assert.deepEqual((await reads()).map((r: any) => r.last).sort(), ['m4', 'm5']);
    });
  });

  describe('events that are not ours or not valid', () => {
    test('someone who is not a member of the conversation: skipped, nothing stored', async () => {
      await put('message.new', msgBody('message.new', { sender: carol }));
      await put('message.read', readBody(carol, 5));
      const result = await processor.drain();
      assert.equal(result.skipped, 2);
      assert.equal((await messages()).length, 0);
      assert.equal((await reads()).length, 0);
      assert.deepEqual(await statusCounts(), { done: 2 });
    });

    test('a conversation we do not know: skipped', async () => {
      await put('message.new', msgBody('message.new', { conv: randomUUID() }));
      assert.equal((await processor.drain()).skipped, 1);
      assert.equal((await messages()).length, 0);
    });

    test('system messages, replies and the system user: skipped', async () => {
      await put('message.new', msgBody('message.new', { extra: { type: 'system' } }));
      await put('message.new', msgBody('message.new', { id: 'm2', extra: { parent_id: 'm1' } }));
      await put('message.new', msgBody('message.new', { id: 'm3', sender: 'consnow-system' }));
      assert.equal((await processor.drain()).skipped, 3);
      assert.equal((await messages()).length, 0);
    });

    test('a signed but broken event goes straight to dead, and the stored error holds no message text', async () => {
      await put('message.new', msgBody('message.new', { text: 'SECRET-TEXT-123', extra: { created_at: 'yesterday' } }));
      const result = await processor.drain();
      assert.equal(result.dead, 1);
      const [row] = await inbox();
      assert.equal(row.status, 'dead');
      assert.ok(!String(row.last_error).includes('SECRET-TEXT-123'));
      assert.equal((await messages()).length, 0);
    });

    test('one broken event does not hold up the good ones behind it', async () => {
      await put('message.new', '{"type":"message.new"}');
      await put('message.new', msgBody('message.new', { id: 'good' }));
      await processor.drain();
      assert.deepEqual((await messages()).map((m: any) => m.id), ['good']);
    });
  });

  describe('failures and restarts', () => {
    const failOn = (text: string) =>
      ds.query(`CREATE OR REPLACE FUNCTION b10_fail() RETURNS trigger AS $$ BEGIN IF NEW.text = '${text}' THEN RAISE EXCEPTION 'simulated database trouble'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
                DROP TRIGGER IF EXISTS b10_fail ON chat_messages;
                CREATE TRIGGER b10_fail BEFORE INSERT OR UPDATE ON chat_messages FOR EACH ROW EXECUTE FUNCTION b10_fail()`);
    const stopFailing = () => ds.query(`DROP TRIGGER IF EXISTS b10_fail ON chat_messages`);

    test('a failed event is retried later with a wait, and succeeds when the trouble is gone', async () => {
      await boot({ ...OFF, retryBaseMs: 60_000 });
      await failOn('boom');
      await put('message.new', msgBody('message.new', { text: 'boom' }));
      const first = await processor.drain();
      assert.equal(first.retried, 1);
      let [row] = await inbox();
      assert.equal(row.status, 'pending');
      assert.equal(row.attempts, 1);
      assert.ok(!String(row.last_error).includes('boom'), 'no message text in the error');
      // not due yet: another drain leaves it alone
      assert.equal((await processor.drain()).retried, 0);
      await stopFailing();
      await ds.query(`UPDATE chat_webhook_inbox SET next_attempt_at = now()`);
      assert.equal((await processor.drain()).mirrored, 1);
      [row] = await inbox();
      assert.equal(row.status, 'done');
      assert.equal((await messages()).length, 1);
    });

    test('an event that keeps failing ends up dead after the last try, and the others still go through', async () => {
      await failOn('boom');
      await put('message.new', msgBody('message.new', { id: 'bad', text: 'boom' }));
      await put('message.new', msgBody('message.new', { id: 'ok', text: 'fine' }));
      for (let i = 0; i < 12; i++) {
        await ds.query(`UPDATE chat_webhook_inbox SET next_attempt_at = now()`);
        await processor.drain();
      }
      const rows = await inbox();
      assert.equal(rows[0].status, 'dead');
      assert.ok(rows[0].attempts >= 5);
      assert.equal(rows[1].status, 'done');
      assert.deepEqual((await messages()).map((m: any) => m.id), ['ok']);
      await stopFailing();
    });

    test('the connection dropping in the middle of an event loses nothing and applies nothing half-way', async () => {
      await ds.query(`CREATE OR REPLACE FUNCTION b10_slow() RETURNS trigger AS $$ BEGIN IF NEW.text = 'slow' THEN PERFORM pg_sleep(1.5); END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
                      DROP TRIGGER IF EXISTS b10_slow ON chat_messages;
                      CREATE TRIGGER b10_slow BEFORE INSERT ON chat_messages FOR EACH ROW EXECUTE FUNCTION b10_slow()`);
      await put('message.new', msgBody('message.new', { id: 'a', text: 'slow' }));
      await put('message.new', msgBody('message.new', { id: 'b', text: 'after' }));
      const running = processor.drain().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 400));
      // the server is "killed" while it works: its database connection is cut
      const killed = await ds.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database() AND state = 'active' AND query LIKE 'INSERT INTO chat_messages%'`);
      await running;
      assert.ok(killed.length >= 1, 'a database connection was really cut');
      assert.deepEqual((await inbox()).map((r: any) => [r.status, r.attempts]), [['pending', 0], ['pending', 0]], 'nothing was lost or half-done');
      assert.equal((await messages()).length, 0);
      await ds.query(`DROP TRIGGER b10_slow ON chat_messages`);
      // a "restarted" server finishes the work
      await boot();
      await processor.drain();
      assert.deepEqual((await messages()).map((m: any) => m.id), ['a', 'b']);
      assert.deepEqual(await statusCounts(), { done: 2 });
    });

    test('three processors working at the same moment handle every event exactly once', async () => {
      for (let i = 0; i < 150; i++) await put('message.new', msgBody('message.new', { id: `m${i}`, text: `t${i}`, created: i + 1 }));
      const results = await Promise.all([processor.drain(), processor.drain(), processor.drain()]);
      assert.equal(results.reduce((n, r) => n + r.mirrored, 0), 150);
      assert.equal((await messages()).length, 150);
      assert.deepEqual(await statusCounts(), { done: 150 });
    });
  });

  describe('a burst and a chaos run', () => {
    const sign = (body: string) => createHmac('sha256', TEST_API_SECRET).update(body).digest('hex');
    const hook = (body: string) =>
      fetch(`${base}/webhooks/stream`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(body) }, body });

    test('1,000 messages through the real webhook endpoint are all mirrored, none twice', async () => {
      const started = Date.now();
      for (let i = 0; i < 20; i++) {
        const batch = await Promise.all(Array.from({ length: 50 }, (_, j) => hook(msgBody('message.new', { id: `burst-${i * 50 + j}`, text: `hello ${i * 50 + j}`, created: i * 50 + j + 1 }))));
        assert.ok(batch.every((r) => r.status === 200));
      }
      const [stored] = await ds.query(`SELECT count(*)::int AS n FROM chat_webhook_inbox`);
      assert.equal(stored.n, 1000);
      await Promise.all([processor.drain(), processor.drain()]);
      assert.equal((await messages()).length, 1000);
      assert.deepEqual(await statusCounts(), { done: 1000 });
      assert.ok(Date.now() - started < 60_000, 'finished in a reasonable time');
    });

    test('chaos: duplicated, shuffled events, random failures and 4 processors still give exactly the truth', async () => {
      // 1. A made-up "truth", the way Stream would end up: 60 messages, some edited, some deleted, and read marks.
      const truth = new Map<string, string | null>();
      const events: [string, string][] = [];
      let clock = 1;
      for (let i = 0; i < 60; i++) {
        const id = `c-${i}`;
        const sender = i % 2 ? alice : bob;
        const created = clock++;
        events.push(['message.new', msgBody('message.new', { id, sender, created, text: `v0-${i}` })]);
        let text: string | null = `v0-${i}`;
        for (let e = 1; e <= i % 4; e++) {
          const updated = clock++;
          text = `v${e}-${i}`;
          events.push(['message.updated', msgBody('message.updated', { id, sender, created, updated, text })]);
        }
        if (i % 5 === 0) {
          events.push(['message.deleted', msgBody('message.deleted', { id, sender, created, deleted: clock++ })]);
          text = null;
        }
        truth.set(id, text);
      }
      const finalReads = new Map<string, number>();
      for (let i = 0; i < 20; i++) {
        const user = i % 2 ? alice : bob;
        const at = clock++;
        events.push(['message.read', readBody(user, at, `c-${i}`)]);
        finalReads.set(user, Math.max(finalReads.get(user) ?? 0, at));
      }
      // 2. Bad delivery: about a third of the events twice, everything in random order.
      const delivered = events.flatMap((e) => (Math.random() < 0.33 ? [e, e] : [e]));
      for (let i = delivered.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [delivered[i], delivered[j]] = [delivered[j], delivered[i]];
      }
      for (const [type, body] of delivered) await put(type, body);
      // 3. Four processors, about one try in five fails at random.
      await boot({ ...OFF, retryBaseMs: 0, beforeApply: () => { if (Math.random() < 0.2) throw new Error('random failure'); } });
      for (let round = 0; round < 40; round++) {
        await ds.query(`UPDATE chat_webhook_inbox SET next_attempt_at = now() WHERE status = 'pending'`);
        await Promise.all([processor.drain(), processor.drain(), processor.drain(), processor.drain()]);
        if (!(await statusCounts()).pending) break;
      }
      // 4. The mirror equals the truth.
      assert.deepEqual((await statusCounts()).pending ?? 0, 0);
      const mirrored = new Map<string, string | null>((await messages()).map((m: any) => [m.id, m.text]));
      assert.equal(mirrored.size, 60);
      for (const [id, text] of truth) assert.equal(mirrored.get(id), text, id);
      const cursors = new Map<string, string>((await reads()).map((r: any) => [r.user_id, r.at]));
      for (const [user, at] of finalReads) assert.equal(cursors.get(user), `2026-12-12T10:00:00.${String(at).padStart(6, '0')}`, user);
    });
  });

  describe('housekeeping', () => {
    test('finished events are removed after 7 days, dead ones after 30, pending ones never', async () => {
      for (const [status, age] of [['done', 8], ['done', 6], ['dead', 31], ['dead', 29], ['pending', 100]] as const) {
        await put('message.new', msgBody('message.new', { id: `h-${status}-${age}` }));
        await ds.query(`UPDATE chat_webhook_inbox SET status = $1, received_at = now() - ($2 || ' days')::interval, processed_at = now() - ($2 || ' days')::interval WHERE id = (SELECT max(id) FROM chat_webhook_inbox)`, [status, String(age)]);
      }
      await processor.cleanup();
      const left = (await ds.query(`SELECT status, count(*)::int AS n FROM chat_webhook_inbox GROUP BY status ORDER BY status`)).map((r: any) => `${r.status}:${r.n}`);
      assert.deepEqual(left, ['dead:1', 'done:1', 'pending:1']);
    });

    test('a webhook that arrives is mirrored at once, without waiting for a timer', async () => {
      await boot({ ...OFF, kickOnReceive: true });
      const res = await fetch(`${base}/webhooks/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': createHmac('sha256', TEST_API_SECRET).update(msgBody('message.new', { id: 'quick' })).digest('hex') },
        body: msgBody('message.new', { id: 'quick' }),
      });
      assert.equal(res.status, 200);
      await processor.idle();
      await new Promise((r) => setTimeout(r, 200));
      await processor.idle();
      assert.deepEqual((await messages()).map((m: any) => m.id), ['quick']);
    });

    test('the answer to Stream does not wait for the mirror, even when the mirror is failing', async () => {
      await boot({ ...OFF, kickOnReceive: true, beforeApply: () => { throw new Error('mirror is broken'); } });
      const body = msgBody('message.new', { id: 'q2' });
      const res = await fetch(`${base}/webhooks/stream`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': createHmac('sha256', TEST_API_SECRET).update(body).digest('hex') }, body });
      assert.equal(res.status, 200);
      await processor.idle();
    });
  });
});
