/**
 * B6: POST /chat/conversations over real HTTP. Real PostgreSQL, real JWT login, real friendship
 * code (ConnectionsService), real controller and services. Only the chat provider is a fake
 * (FakeMessagingProvider), so provider trouble can be simulated. Skipped unless TEST_DATABASE_URL is set.
 */
import 'reflect-metadata';
import '../db-tests/test-jwt-secret';
import { test, describe, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { NestExpressApplication } from '@nestjs/platform-express';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { AuthService } from '../auth/auth.service';
import { ConnectionsService } from '../connections/connections.service';
import { createTestDatabase, skipWithoutDatabase as skip } from '../db-tests/test-db';
import { Connection } from '../entities/connection.entity';
import { ConnectionRequest } from '../entities/connection-request.entity';
import { User } from '../entities/user.entity';
import { startChatApp, TEST_API_SECRET } from './chat-test-app';
import { ChatConversation } from './entities/chat-conversation.entity';
import { ChatConversationMember } from './entities/chat-conversation-member.entity';
import { ChatProviderUser } from './entities/chat-provider-user.entity';
import { FakeMessagingProvider } from './provider/fake-messaging.provider';

type Person = { user: User; jwt: string };

describe('POST /chat/conversations (real HTTP, real PostgreSQL, fake chat provider)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let ds: DataSource;
  let app: NestExpressApplication;
  let base: string;
  let provider: FakeMessagingProvider;
  let auth: AuthService;
  let friends: ConnectionsService;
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

  beforeEach(async () => {
    await app?.close();
    // Every test starts with no chat rows, so counts like "one conversation" are exact.
    await ds.query('TRUNCATE chat_conversations, chat_provider_users CASCADE');
    ({ app, base, provider } = await startChatApp(ds));
    auth = app.get(AuthService);
    friends = new ConnectionsService(ds.getRepository(Connection), ds.getRepository(User), ds.getRepository(ConnectionRequest));
  });

  async function register(name = 'Person'): Promise<Person> {
    seq += 1;
    const r = await auth.register({ name, email: `b6-${seq}-${Date.now()}@test.local`, password: 'password123' });
    return { user: await ds.getRepository(User).findOneByOrFail({ id: r.user.id }), jwt: r.token };
  }
  async function friendPair(): Promise<[Person, Person]> {
    const [a, b] = [await register('Alice'), await register('Bob')];
    await friends.createConnection(a.user.id, b.user.connectionCode);
    return [a, b];
  }

  const open = (who: Person | string | undefined, body: unknown) =>
    fetch(`${base}/chat/conversations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(who ? { authorization: `Bearer ${typeof who === 'string' ? who : who.jwt}` } : {}),
      },
      body: JSON.stringify(body),
    });
  const conversationRows = () => ds.getRepository(ChatConversation).find();

  // ── Friends ─────────────────────────────────────────────────────────────

  test('friends get one conversation with the exact fields; the channel has both members', async () => {
    const [alice, bob] = await friendPair();
    const res = await open(alice, { peerId: bob.user.id });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ['conversationId', 'provider']);
    assert.deepEqual(body.provider, { type: 'stream', channelId: body.conversationId });
    assert.deepEqual(provider.channelMembers(body.provider.channelId), [alice.user.id, bob.user.id].sort());
    assert.equal(provider.userName(alice.user.id), 'Alice');
    assert.equal(provider.userName(bob.user.id), 'Bob');
    assert.ok(!JSON.stringify(body).includes(TEST_API_SECRET));
  });

  test('our records match: provider users, synced members, channel creation time', async () => {
    const [alice, bob] = await friendPair();
    const body = await (await open(alice, { peerId: bob.user.id })).json();
    const users = await ds.getRepository(ChatProviderUser).find();
    assert.deepEqual(users.map((u) => u.userId).sort(), [alice.user.id, bob.user.id].sort());
    const members = await ds.getRepository(ChatConversationMember).findBy({ conversationId: body.conversationId });
    assert.equal(members.length, 2);
    assert.ok(members.every((m) => m.desiredMember && m.syncedMember));
    const [row] = await conversationRows();
    assert.ok(row.providerCreatedAt);
  });

  test('both sides, repeated, and an upper-case id all give the same conversation', async () => {
    const [alice, bob] = await friendPair();
    const first = await (await open(alice, { peerId: bob.user.id })).json();
    const again = await (await open(alice, { peerId: bob.user.id })).json();
    const fromBob = await (await open(bob, { peerId: alice.user.id })).json();
    const upper = await (await open(alice, { peerId: bob.user.id.toUpperCase() })).json();
    for (const other of [again, fromBob, upper]) assert.deepEqual(other, first);
    assert.equal((await conversationRows()).length, 1);
    assert.equal(provider.userCount(), 3, 'Alice, Bob and the system user that makes channels');
  });

  test('10 parallel opens from both sides give one conversation and one channel', async () => {
    const [alice, bob] = await friendPair();
    const calls = Array.from({ length: 10 }, (_, i) =>
      i % 2 ? open(alice, { peerId: bob.user.id }) : open(bob, { peerId: alice.user.id }),
    );
    const results = await Promise.all(calls);
    assert.deepEqual(results.map((r) => r.status), Array(10).fill(200));
    const ids = new Set((await Promise.all(results.map((r) => r.json()))).map((b) => b.conversationId));
    assert.equal(ids.size, 1);
    assert.equal((await conversationRows()).length, 1);
    assert.equal(provider.channelMembers([...ids][0])!.length, 2);
  });

  // ── Who is refused ──────────────────────────────────────────────────────

  test('a stranger, a never-existed id and a disconnected friend all get the same 403 and nothing is created', async () => {
    const [alice] = await friendPair();
    const carol = await register('Carol');
    const dave = await register('Dave');
    await friends.createConnection(alice.user.id, dave.user.connectionCode);
    await friends.disconnect(alice.user.id, dave.user.id);
    const answers: string[] = [];
    for (const peerId of [carol.user.id, randomUUID(), dave.user.id]) {
      const res = await open(alice, { peerId });
      assert.equal(res.status, 403, peerId);
      answers.push(await res.text());
    }
    assert.equal(new Set(answers).size, 1, 'the three answers are identical');
    assert.equal((await conversationRows()).length, 0);
    assert.equal(provider.userCount(), 0, 'the provider was not called');
  });

  test('disconnect blocks both sides; undo brings back the same conversation', async () => {
    const [alice, bob] = await friendPair();
    const before = await (await open(alice, { peerId: bob.user.id })).json();
    await friends.disconnect(alice.user.id, bob.user.id);
    assert.equal((await open(alice, { peerId: bob.user.id })).status, 403);
    assert.equal((await open(bob, { peerId: alice.user.id })).status, 403);
    await friends.undoDisconnect(alice.user.id, bob.user.id);
    const after = await (await open(bob, { peerId: alice.user.id })).json();
    assert.deepEqual(after, before);
  });

  test('Eve cannot open or learn about the chat of two other friends', async () => {
    const [alice] = await friendPair();
    const eve = await register('Eve');
    const res = await open(eve, { peerId: alice.user.id });
    assert.equal(res.status, 403);
    assert.equal((await conversationRows()).length, 0);
  });

  // ── Bad input ───────────────────────────────────────────────────────────

  test('self, bad ids, wrong types, missing and extra fields all give 400 and call nothing', async () => {
    const [alice, bob] = await friendPair();
    const bodies: unknown[] = [
      { peerId: alice.user.id },
      { peerId: 'not-a-uuid' },
      { peerId: '' },
      { peerId: null },
      { peerId: 123 },
      { peerId: [bob.user.id] },
      { peerId: { id: bob.user.id } },
      { peerId: `${bob.user.id}\u0000` },
      { peerId: bob.user.id, extra: 1 },
      { peerId: bob.user.id, userId: alice.user.id },
      {},
      [],
      'text',
    ];
    for (const body of bodies) {
      const res = await open(alice, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal((await conversationRows()).length, 0);
    assert.equal(provider.userCount(), 0);
  });

  test('a body that is not JSON and an oversized body are refused, never a 500', async () => {
    const [alice, bob] = await friendPair();
    const bad = await fetch(`${base}/chat/conversations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${alice.jwt}` },
      body: '{nope',
    });
    assert.equal(bad.status, 400);
    const big = await open(alice, { peerId: bob.user.id, pad: 'x'.repeat(5 * 1024 * 1024) });
    assert.ok([400, 413].includes(big.status), `big gave ${big.status}`);
  });

  // ── Who may call ────────────────────────────────────────────────────────

  test('no JWT, a forged JWT and a deleted user all give 401 and touch nothing', async () => {
    const [alice, bob] = await friendPair();
    const forged = new JwtService({ secret: 'other' }).sign({ sub: alice.user.id, email: alice.user.email });
    assert.equal((await open(undefined, { peerId: bob.user.id })).status, 401);
    assert.equal((await open('garbage', { peerId: bob.user.id })).status, 401);
    assert.equal((await open(forged, { peerId: bob.user.id })).status, 401);
    await auth.deleteAccount(alice.user.id); // the real account deletion
    assert.equal((await open(alice, { peerId: bob.user.id })).status, 401);
    assert.equal((await conversationRows()).length, 0);
    assert.equal(provider.userCount(), 0);
  });

  // ── Rate limit: 30 per minute per user ──────────────────────────────────

  test('the 31st open in a minute is 429; another user and the token endpoint are unaffected', async () => {
    const [alice, bob] = await friendPair();
    for (let i = 1; i <= 30; i++) assert.equal((await open(alice, { peerId: bob.user.id })).status, 200, `open ${i}`);
    assert.equal((await open(alice, { peerId: bob.user.id })).status, 429);
    assert.equal((await open(bob, { peerId: alice.user.id })).status, 200);
    const token = await fetch(`${base}/chat/token`, { method: 'POST', headers: { authorization: `Bearer ${alice.jwt}` } });
    assert.equal(token.status, 201);
  });

  // ── Provider trouble ────────────────────────────────────────────────────

  for (const kind of ['timeout', 'unavailable', 'rate_limited'] as const) {
    test(`provider ${kind}: 503, members not marked synced, and a retry succeeds with the same conversation`, async () => {
      const [alice, bob] = await friendPair();
      provider.failNext(kind);
      const res = await open(alice, { peerId: bob.user.id });
      assert.equal(res.status, 503);
      assert.ok(!(await res.text()).includes(TEST_API_SECRET));
      const [row] = await conversationRows();
      assert.equal(row.providerCreatedAt, null, 'the provider does not have the channel yet');
      const members = await ds.getRepository(ChatConversationMember).findBy({ conversationId: row.id });
      assert.ok(members.every((m) => !m.syncedMember));
      const retry = await (await open(alice, { peerId: bob.user.id })).json();
      assert.equal(retry.conversationId, row.id);
      assert.equal((await conversationRows()).length, 1);
      assert.equal(provider.channelMembers(row.id)!.length, 2);
    });
  }

  test('the provider fails on the channel step after the users exist: 503, then the retry works', async () => {
    const [alice, bob] = await friendPair();
    const original = provider.upsertUser.bind(provider);
    let calls = 0;
    provider.upsertUser = async (u) => {
      await original(u);
      if (++calls === 2) provider.failNext('unavailable'); // the next call is ensureChannel
    };
    assert.equal((await open(alice, { peerId: bob.user.id })).status, 503);
    assert.equal((await open(alice, { peerId: bob.user.id })).status, 200);
  });

  test('the provider rejects the request: generic 500', async () => {
    const [alice, bob] = await friendPair();
    provider.failNext('rejected');
    const res = await open(alice, { peerId: bob.user.id });
    assert.equal(res.status, 500);
    assert.ok(!(await res.text()).includes(TEST_API_SECRET));
  });

  // ── Timing ──────────────────────────────────────────────────────────────

  test('a disconnect while the channel is being made leaves nobody in the channel and the caller gets 403', async () => {
    const [alice, bob] = await friendPair();
    provider.setDelay(250);
    const pending = open(alice, { peerId: bob.user.id });
    await new Promise((r) => setTimeout(r, 120));
    await friends.disconnect(alice.user.id, bob.user.id);
    const res = await pending;
    provider.setDelay(0);
    assert.equal(res.status, 403);
    const [row] = await conversationRows();
    assert.deepEqual(provider.channelMembers(row.id) ?? [], []);
  });
});
