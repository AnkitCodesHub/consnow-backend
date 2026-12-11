/**
 * B9: POST /webhooks/stream over real HTTP, real PostgreSQL, real controller. Requests are signed
 * the way Stream signs them (HMAC-SHA256 of the body with the API secret). Skipped unless
 * TEST_DATABASE_URL is set. Real events from Stream itself need a public URL (staging, P4).
 */
import 'reflect-metadata';
import '../db-tests/test-jwt-secret';
import { test, describe, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DataSource } from 'typeorm';
import { createTestDatabase, skipWithoutDatabase as skip } from '../db-tests/test-db';
import { startChatApp, TEST_API_KEY, TEST_API_SECRET } from './chat-test-app';
import { ChatWebhookEvent } from './entities/chat-webhook-event.entity';

const sign = (body: Buffer | string, secret = TEST_API_SECRET) => createHmac('sha256', secret).update(body).digest('hex');
const event = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'message.new',
    created_at: new Date().toISOString(),
    cid: 'consnow_dm:abc',
    message: { id: 'm-1', text: 'hello', user: { id: 'u-1' } },
    ...over,
  });
const hash = (body: string) => `sha256:${createHash('sha256').update(body).digest('hex')}`;

describe('POST /webhooks/stream (real HTTP, real PostgreSQL)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let ds: DataSource;
  let app: NestExpressApplication;
  let base: string;

  before(async () => {
    db = await createTestDatabase();
    ds = db.ds;
    await ds.runMigrations();
  });
  after(async () => {
    await app?.close();
    await db?.drop();
  });
  beforeEach(async () => {
    await app?.close();
    await ds.query('TRUNCATE chat_webhook_inbox RESTART IDENTITY');
    ({ app, base } = await startChatApp(ds));
  });

  const rows = () => ds.getRepository(ChatWebhookEvent).find({ order: { id: 'ASC' } });
  const hook = (body: string | Buffer, headers: Record<string, string> = {}, signWith: string | null = sign(body)) =>
    fetch(`${base}/webhooks/stream`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': TEST_API_KEY,
        ...(signWith === null ? {} : { 'x-signature': signWith }),
        ...headers,
      },
      body: typeof body === 'string' ? body : new Uint8Array(body),
    });

  describe('a genuine, signed event', () => {
    test('is stored once, byte for byte, as pending, and answered quickly', async () => {
      const body = event();
      const t0 = Date.now();
      const res = await hook(body);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
      assert.ok(Date.now() - t0 < 2000);
      const all = await rows();
      assert.equal(all.length, 1);
      assert.equal(all[0].provider, 'stream');
      assert.equal(all[0].eventType, 'message.new');
      assert.equal(all[0].status, 'pending');
      assert.equal(all[0].payload, body);
      assert.equal(all[0].eventId, hash(body));
      assert.equal(all[0].attempts, 0);
    });

    test('needs no login: the signature is the only credential', async () => {
      assert.equal((await hook(event())).status, 200);
    });

    test('text with non-ASCII characters and an emoji is kept exactly', async () => {
      const body = event({ message: { id: 'm-2', text: 'héllo ✓ 😀 \u0000-free', user: { id: 'u' } } });
      assert.equal((await hook(body)).status, 200);
      assert.equal((await rows())[0].payload, body);
    });

    test('a gzipped body is accepted: the signature covers the unpacked bytes', async () => {
      const body = event({ message: { id: 'm-3', text: 'zipped', user: { id: 'u' } } });
      const res = await hook(gzipSync(body), { 'content-encoding': 'gzip' }, sign(body));
      assert.equal(res.status, 200);
      assert.equal((await rows())[0].payload, body);
    });

    for (const type of ['message.new', 'message.updated', 'message.deleted', 'message.read', 'notification.mark_read']) {
      test(`${type} is stored`, async () => {
        assert.equal((await hook(event({ type }))).status, 200);
        assert.equal((await rows())[0].eventType, type);
      });
    }

    test('an event type we do not use is acknowledged but not stored', async () => {
      assert.equal((await hook(event({ type: 'user.presence.changed' }))).status, 200);
      assert.equal((await hook(event({ type: 'channel.updated' }))).status, 200);
      assert.equal((await rows()).length, 0);
    });
  });

  describe('Mallory, who does not have the secret', () => {
    const expectNothingStored = async (res: Response) => {
      assert.equal(res.status, 401);
      assert.equal((await rows()).length, 0);
      const text = await res.text();
      assert.ok(!text.includes(TEST_API_SECRET));
    };

    test('no signature', async () => expectNothingStored(await hook(event(), {}, null)));
    test('an empty signature', async () => expectNothingStored(await hook(event(), {}, '')));
    test('a made-up signature', async () => expectNothingStored(await hook(event(), {}, 'ab'.repeat(32))));
    test('a signature made with the wrong secret', async () => expectNothingStored(await hook(event(), {}, sign(event(), 'guess'))));
    test('a real signature on a changed body (tampering)', async () => {
      const real = event();
      const signature = sign(real);
      await expectNothingStored(await hook(real.replace('hello', 'HELLO'), {}, signature));
    });
    test('the signature of a different event', async () => expectNothingStored(await hook(event(), {}, sign(event({ cid: 'other' })))));
    test('a signature that is not hex', async () => expectNothingStored(await hook(event(), {}, '!'.repeat(64))));
    test('a valid signature but the wrong API key header', async () => {
      await expectNothingStored(await hook(event(), { 'x-api-key': 'someone-elses-key' }));
    });
    test('a gzipped bomb', async () => {
      const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x61));
      const res = await hook(bomb, { 'content-encoding': 'gzip' }, sign('x'));
      assert.ok(res.status >= 400 && res.status < 500, `HTTP ${res.status}`);
      assert.equal((await rows()).length, 0);
    });
    test('a 5 MB body', async () => {
      const big = event({ message: { id: 'm', text: 'x'.repeat(5 * 1024 * 1024), user: { id: 'u' } } });
      const res = await hook(big);
      assert.ok(res.status >= 400 && res.status < 500, `HTTP ${res.status}`);
      assert.equal((await rows()).length, 0);
      assert.equal((await hook(event())).status, 200, 'the server is still fine');
    });
    test('the secret does not appear in a response to a forged request', async () => {
      const res = await hook(event(), {}, 'x');
      assert.ok(!(await res.text()).includes(TEST_API_SECRET));
    });
  });

  describe('repeats and replays', () => {
    test('the same event twice (Stream retrying) is stored once, both times answered 200', async () => {
      const body = event();
      assert.equal((await hook(body)).status, 200);
      assert.equal((await hook(body)).status, 200);
      assert.equal((await rows()).length, 1);
    });

    test('a replay of a real event with a new webhook id header is still one row (the header is not signed)', async () => {
      const body = event();
      await hook(body, { 'x-webhook-id': 'one' });
      await hook(body, { 'x-webhook-id': 'two' });
      await hook(body, { 'x-webhook-id': 'x'.repeat(500) });
      assert.equal((await rows()).length, 1);
    });

    test('50 identical events at the same moment leave one row', async () => {
      const body = event();
      const all = await Promise.all(Array.from({ length: 50 }, () => hook(body)));
      assert.ok(all.every((r) => r.status === 200));
      assert.equal((await rows()).length, 1);
    });

    test('50 different events at the same moment leave 50 rows', async () => {
      const all = await Promise.all(Array.from({ length: 50 }, (_, i) => hook(event({ message: { id: `m-${i}`, text: `t${i}`, user: { id: 'u' } } }))));
      assert.ok(all.every((r) => r.status === 200));
      assert.equal((await rows()).length, 50);
    });
  });

  describe('signed but not usable', () => {
    test('a body that is not JSON is refused and not stored', async () => {
      const res = await hook('this is not json');
      assert.equal(res.status, 400);
      assert.equal((await rows()).length, 0);
    });
    test('JSON without a type is refused and not stored', async () => {
      assert.equal((await hook(JSON.stringify({ hello: 'world' }))).status, 400);
      assert.equal((await hook(JSON.stringify([1, 2, 3]))).status, 400);
      assert.equal((await hook(JSON.stringify({ type: 42 }))).status, 400);
      assert.equal((await rows()).length, 0);
    });
    test('an empty body is refused', async () => {
      assert.ok((await hook('')).status >= 400);
      assert.equal((await rows()).length, 0);
    });
    test('a body sent with another content type is refused, not stored', async () => {
      const body = event();
      const res = await hook(body, { 'content-type': 'text/plain' });
      assert.ok(res.status >= 400 && res.status < 500, `HTTP ${res.status}`);
      assert.equal((await rows()).length, 0);
    });
  });

  test('the other chat endpoints still need a login', async () => {
    assert.equal((await fetch(`${base}/chat/token`, { method: 'POST' })).status, 401);
  });
});
