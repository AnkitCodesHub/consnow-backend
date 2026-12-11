/**
 * B7: the chat channel's members follow the friendship. Everything runs over real HTTP with real
 * login, real PostgreSQL and the real friendship code; only the chat provider is a fake
 * (FakeMessagingProvider), so Stream outages can be simulated. Skipped unless TEST_DATABASE_URL is set.
 */
import 'reflect-metadata';
import '../db-tests/test-jwt-secret';
import { test, describe, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DataSource } from 'typeorm';
import { AuthService } from '../auth/auth.service';
import { ConnectionsService } from '../connections/connections.service';
import { createTestDatabase, skipWithoutDatabase as skip } from '../db-tests/test-db';
import { Connection } from '../entities/connection.entity';
import { ConnectionRequest } from '../entities/connection-request.entity';
import { User } from '../entities/user.entity';
import { ChatPolicyService } from './chat-policy.service';
import { QUIET_SYNC, startChatApp, TEST_API_SECRET } from './chat-test-app';
import { ChatConversationMember } from './entities/chat-conversation-member.entity';
import { MembershipSyncService } from './membership-sync.service';
import { FakeMessagingProvider } from './provider/fake-messaging.provider';
import { MESSAGING_PROVIDER } from './provider/messaging-provider';
import { ChatConversation } from './entities/chat-conversation.entity';

type Person = { id: string; jwt: string; code: string };

describe('channel members follow the friendship (real HTTP, real PostgreSQL, fake chat provider)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let ds: DataSource;
  let app: NestExpressApplication;
  let base: string;
  let provider: FakeMessagingProvider;
  let sync: MembershipSyncService;
  let auth: AuthService;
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

  async function boot(options = QUIET_SYNC) {
    await app?.close();
    ({ app, base, provider } = await startChatApp<FakeMessagingProvider>(ds, undefined, options));
    sync = app.get(MembershipSyncService);
    auth = app.get(AuthService);
  }
  beforeEach(async () => {
    await ds.query('TRUNCATE chat_conversations, chat_provider_users CASCADE');
    await boot();
  });

  async function register(name: string): Promise<Person> {
    seq += 1;
    const r = await auth.register({ name, email: `b7-${seq}-${Date.now()}@test.local`, password: 'password123' });
    return { id: r.user.id, jwt: r.token, code: r.user.connectionCode };
  }
  const call = (who: Person, method: string, path: string, body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${who.jwt}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const connect = (a: Person, b: Person) => call(a, 'POST', '/connections', { connectionCode: b.code });
  const disconnect = (a: Person, b: Person) => call(a, 'POST', `/connections/${b.id}/disconnect`);
  const undo = (a: Person, b: Person) => call(a, 'POST', `/connections/${b.id}/undo-disconnect`);
  const settle = () => sync.idle();

  /** Friends with an open conversation. Returns the channel id. */
  async function friendsWithChat(): Promise<{ a: Person; b: Person; channelId: string }> {
    const [a, b] = [await register('Alice'), await register('Bob')];
    assert.equal((await connect(a, b)).status, 201);
    const res = await call(a, 'POST', '/chat/conversations', { peerId: b.id });
    assert.equal(res.status, 200);
    const { conversationId } = await res.json();
    return { a, b, channelId: conversationId };
  }
  const members = (channelId: string) => provider.channelMembers(channelId) ?? [];
  const bothIn = (a: Person, b: Person) => [a.id, b.id].sort();
  const rows = (channelId: string) =>
    ds.getRepository(ChatConversationMember).findBy({ conversationId: channelId });

  // ── Disconnect and undo ─────────────────────────────────────────────────

  test('disconnect removes both from the channel; undo puts both back', async () => {
    const { a, b, channelId } = await friendsWithChat();
    assert.deepEqual(members(channelId), bothIn(a, b));

    assert.equal((await disconnect(a, b)).status, 201);
    await settle();
    assert.deepEqual(members(channelId), []);
    assert.ok((await rows(channelId)).every((r) => !r.desiredMember && !r.syncedMember));

    assert.equal((await undo(a, b)).status, 201);
    await settle();
    assert.deepEqual(members(channelId), bothIn(a, b));
    assert.ok((await rows(channelId)).every((r) => r.desiredMember && r.syncedMember));
  });

  test('the other side disconnecting works the same, and a second disconnect changes nothing', async () => {
    const { a, b, channelId } = await friendsWithChat();
    await disconnect(b, a);
    await disconnect(a, b);
    await settle();
    assert.deepEqual(members(channelId), []);
  });

  test('a new friendship with no conversation yet does nothing and creates nothing', async () => {
    const [a, b] = [await register('A'), await register('B')];
    await connect(a, b);
    await settle();
    assert.equal(provider.userCount(), 0);
    assert.equal((await ds.getRepository(ChatConversation).count()), 0);
  });

  test('a conversation the chat service never got is not sent anything on disconnect', async () => {
    const [a, b] = [await register('A'), await register('B')];
    await connect(a, b);
    provider.failNext('unavailable'); // opening fails, so the row exists but the channel does not
    assert.equal((await call(a, 'POST', '/chat/conversations', { peerId: b.id })).status, 503);
    const calls: string[] = [];
    const remove = provider.removeMembers.bind(provider);
    provider.removeMembers = async (...args) => { calls.push('remove'); return remove(...args); };
    await disconnect(a, b);
    await settle();
    assert.deepEqual(calls, []);
    const [row] = await ds.getRepository(ChatConversation).find();
    assert.ok((await rows(row.id)).every((r) => !r.desiredMember && !r.syncedMember));
  });

  // ── Stream trouble ──────────────────────────────────────────────────────

  test('Stream down during a disconnect: the failure is recorded, and the next sweep removes them', async () => {
    const { a, b, channelId } = await friendsWithChat();
    provider.failNext('unavailable');
    await disconnect(a, b);
    await settle();
    assert.deepEqual(members(channelId), bothIn(a, b), 'still in the channel: Stream was down');
    for (const r of await rows(channelId)) {
      assert.equal(r.desiredMember, false);
      assert.equal(r.syncedMember, true);
      assert.equal(r.syncAttempts, 1);
      assert.equal(r.lastSyncError, 'unavailable', 'only the kind of failure is kept');
      assert.ok(!(r.lastSyncError ?? '').includes(TEST_API_SECRET));
    }
    await sync.sweep();
    assert.deepEqual(members(channelId), []);
    assert.ok((await rows(channelId)).every((r) => !r.syncedMember && r.syncAttempts === 0 && r.lastSyncError === null));
  });

  test('Stream down during an undo: they stay out, then the sweep brings them back', async () => {
    const { a, b, channelId } = await friendsWithChat();
    await disconnect(a, b);
    await settle();
    provider.failNext('timeout');
    await undo(a, b);
    await settle();
    assert.deepEqual(members(channelId), []);
    await sync.sweep();
    assert.deepEqual(members(channelId), bothIn(a, b));
  });

  test('a rejected request is recorded and the failure count grows on each sweep; a good call then clears it', async () => {
    const { a, b, channelId } = await friendsWithChat();
    provider.failNext('rejected');
    await disconnect(a, b);
    await settle();
    provider.failNext('rejected');
    await sync.sweep();
    assert.ok((await rows(channelId)).every((r) => r.syncAttempts === 2 && r.lastSyncError === 'rejected'));
    await sync.sweep();
    assert.deepEqual(members(channelId), []);
  });

  test('a failed sync is retried by itself after a short wait, without any sweep', async () => {
    await boot({ ...QUIET_SYNC, retryDelayMs: 50 });
    const { a, b, channelId } = await friendsWithChat();
    provider.failNext('unavailable');
    await disconnect(a, b);
    await settle();
    await new Promise((r) => setTimeout(r, 400));
    await settle();
    assert.deepEqual(members(channelId), []);
  });

  // ── Repair of missed events ─────────────────────────────────────────────

  /** A disconnect nobody hears about: a second ConnectionsService has no listeners. */
  async function silentDisconnect(a: Person, b: Person) {
    const quiet = new ConnectionsService(ds.getRepository(Connection), ds.getRepository(User), ds.getRepository(ConnectionRequest));
    await quiet.disconnect(a.id, b.id);
  }

  test('a missed disconnect is repaired by the sweep', async () => {
    const { a, b, channelId } = await friendsWithChat();
    await silentDisconnect(a, b);
    await settle();
    assert.deepEqual(members(channelId), bothIn(a, b), 'nobody noticed yet');
    await sync.sweep();
    assert.deepEqual(members(channelId), []);
  });

  test('the sweep also runs once when the server starts', async () => {
    const { a, b, channelId } = await friendsWithChat();
    await silentDisconnect(a, b);
    const fresh = new MembershipSyncService(
      ds.getRepository(ChatConversation),
      app.get(ChatPolicyService),
      app.get(MESSAGING_PROVIDER),
      app.get(ConnectionsService),
      { ...QUIET_SYNC, sweepOnStart: true },
    );
    fresh.onApplicationBootstrap();
    await fresh.idle();
    assert.deepEqual(members(channelId), []);
    fresh.onModuleDestroy();
  });

  test('asking for a token repairs that user\'s conversations, and only theirs', async () => {
    const mine = await friendsWithChat();
    const other = await friendsWithChat();
    await silentDisconnect(mine.a, mine.b);
    await silentDisconnect(other.a, other.b);
    assert.equal((await call(mine.a, 'POST', '/chat/token')).status, 201);
    await settle();
    assert.deepEqual(members(mine.channelId), [], 'repaired');
    assert.deepEqual(members(other.channelId), bothIn(other.a, other.b), 'someone else\'s is left for the sweep');
  });

  test('a token call still works when the repair behind it fails', async () => {
    const mine = await friendsWithChat();
    await silentDisconnect(mine.a, mine.b);
    // upsertUser + createUserToken succeed; the repair's own provider call fails
    const original = provider.createUserToken.bind(provider);
    provider.createUserToken = async (...args) => { const t = await original(...args); provider.failNext('unavailable', 3); return t; };
    assert.equal((await call(mine.a, 'POST', '/chat/token')).status, 201);
    await settle();
  });

  // ── Timing ──────────────────────────────────────────────────────────────

  test('20 syncs of the same pair at once end in the right state', async () => {
    const { a, b, channelId } = await friendsWithChat();
    await silentDisconnect(a, b);
    await Promise.all(Array.from({ length: 20 }, () => sync.syncPair(a.id, b.id)));
    assert.deepEqual(members(channelId), []);
    const again = await Promise.all(Array.from({ length: 20 }, () => sync.syncPair(a.id, b.id)));
    assert.ok(again.every((r) => r.status === 'ok'));
  });

  test('bursts of disconnect, undo and sync at the same moment: afterwards the channel matches the friendship', async () => {
    const { a, b, channelId } = await friendsWithChat();
    const policy = app.get(ChatPolicyService);
    const ops = [
      () => disconnect(a, b),
      () => disconnect(b, a),
      () => undo(a, b),
      () => undo(b, a),
      () => sync.syncPair(a.id, b.id),
    ];
    for (let round = 0; round < 40; round++) {
      const burst = Array.from({ length: 3 }, () => ops[Math.floor(Math.random() * ops.length)]());
      await Promise.all(burst);
      await settle();
      const friends = await policy.canChat(a.id, b.id);
      assert.deepEqual(members(channelId), friends ? bothIn(a, b) : [], `round ${round}, friends=${friends}`);
      const dbRows = await rows(channelId);
      assert.ok(dbRows.every((r) => r.desiredMember === friends && r.syncedMember === friends), `records, round ${round}`);
    }
  });

  test('disconnect while a sync is in the middle of talking to Stream', async () => {
    const { a, b, channelId } = await friendsWithChat();
    await disconnect(a, b);
    await settle();
    provider.setDelay(150);
    const undoing = undo(a, b); // the add-back runs slowly
    await new Promise((r) => setTimeout(r, 60));
    const again = disconnect(a, b); // and the friendship ends again meanwhile
    await Promise.all([undoing, again]);
    await settle();
    provider.setDelay(0);
    const friends = await app.get(ChatPolicyService).canChat(a.id, b.id);
    assert.deepEqual(members(channelId), friends ? bothIn(a, b) : []);
  });
});
