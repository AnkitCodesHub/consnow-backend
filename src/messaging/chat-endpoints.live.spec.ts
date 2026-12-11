/**
 * LIVE: the B5 and B6 endpoints against the real Stream development app ("consnow-dev").
 * Real HTTP, real JWT login, real PostgreSQL (throwaway), real Stream. Runs only when ALL are set:
 *   STREAM_LIVE_TESTS=consnow-dev, STREAM_API_KEY, STREAM_API_SECRET, TEST_DATABASE_URL
 * otherwise it is skipped and must be reported as "not run". Never aim it at production.
 *
 * Uses Stream's built-in "messaging" channel type, because our own type "consnow_dm" is only
 * created in step B8. The last test is a probe for B8: it RECORDS what a stranger can do, it
 * does not assert. Every user and channel created here is deleted at the end.
 */
import 'reflect-metadata';
import '../db-tests/test-jwt-secret';
import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { DataSource } from 'typeorm';
import { AuthService } from '../auth/auth.service';
import { ConnectionsService } from '../connections/connections.service';
import { createTestDatabase, skipWithoutDatabase } from '../db-tests/test-db';
import { Connection } from '../entities/connection.entity';
import { ConnectionRequest } from '../entities/connection-request.entity';
import { User } from '../entities/user.entity';
import { startChatApp } from './chat-test-app';
import { MembershipSyncService } from './membership-sync.service';
import { Secret } from './messaging.config';
import { StreamMessagingProvider } from './provider/stream-messaging.provider';
import { createMessagingProvider } from './provider/create-provider';

const key = process.env.STREAM_API_KEY;
const secret = process.env.STREAM_API_SECRET;
const liveOn = process.env.STREAM_LIVE_TESTS === 'consnow-dev' && !!key && !!secret;
const skip = !liveOn ? 'set STREAM_LIVE_TESTS=consnow-dev and the development keys' : skipWithoutDatabase;
const STREAM = 'https://chat.stream-io-api.com';

describe('B5 and B6 endpoints against real Stream (consnow-dev)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let ds: DataSource;
  let app: Awaited<ReturnType<typeof startChatApp>>['app'];
  let base: string;
  let provider: StreamMessagingProvider;
  const created = { users: [] as string[], channels: [] as string[] };

  before(async () => {
    db = await createTestDatabase();
    ds = db.ds;
    await ds.runMigrations();
    provider = new StreamMessagingProvider({ apiKey: key!, apiSecret: new Secret(secret!), channelType: 'messaging' });
    ({ app, base } = await startChatApp(ds, provider));
  });
  after(async () => {
    for (const c of created.channels) await provider.deleteChannel(c).catch(() => undefined);
    for (const u of created.users) await provider.deleteUser(u).catch(() => undefined);
    await app?.close();
    await db?.drop();
  });

  const post = (jwt: string, path: string, body?: unknown) =>
    fetch(base + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  /** What Stream itself says about a channel when asked with a user's own token. */
  const streamQuery = (token: string, userId: string, channelId: string) =>
    fetch(`${STREAM}/channels/messaging/${channelId}/query?api_key=${key}&user_id=${userId}`, {
      method: 'POST',
      headers: { authorization: token, 'stream-auth-type': 'jwt', 'content-type': 'application/json' },
      body: JSON.stringify({ state: true }),
    });

  test('token and conversation work for real, and Stream accepts the token', async () => {
    const auth = app.get(AuthService);
    const friends = new ConnectionsService(ds.getRepository(Connection), ds.getRepository(User), ds.getRepository(ConnectionRequest));
    const reg = async (name: string) => {
      const r = await auth.register({ name, email: `live-${name}-${Date.now()}@test.local`, password: 'password123' });
      created.users.push(r.user.id);
      return { id: r.user.id, jwt: r.token, code: r.user.connectionCode };
    };
    const [alice, bob, carol] = [await reg('Alice'), await reg('Bob'), await reg('Carol')];
    await friends.createConnection(alice.id, bob.code);

    // B5: a token for each, accepted by Stream.
    const tokens: Record<string, { token: string }> = {};
    for (const p of [alice, bob, carol]) {
      const res = await post(p.jwt, '/chat/token');
      assert.equal(res.status, 201);
      tokens[p.id] = await res.json();
    }
    // B6: friends open a conversation; a stranger is refused.
    const res = await post(alice.jwt, '/chat/conversations', { peerId: bob.id });
    assert.equal(res.status, 200);
    const conversation = await res.json();
    created.channels.push(conversation.provider.channelId);
    assert.equal((await post(carol.jwt, '/chat/conversations', { peerId: alice.id })).status, 403);

    // Stream agrees: Alice, with her own token, sees a channel with exactly Alice and Bob.
    const asAlice = await streamQuery(tokens[alice.id].token, alice.id, conversation.provider.channelId);
    assert.ok([200, 201].includes(asAlice.status), `Stream accepted Alice's token (HTTP ${asAlice.status})`);
    const members = ((await asAlice.json()) as { members: { user_id: string }[] }).members.map((m) => m.user_id).sort();
    assert.deepEqual(members, [alice.id, bob.id].sort());

    // A damaged token is refused by Stream.
    const damaged = tokens[alice.id].token.slice(0, -3) + 'abc';
    assert.ok(![200, 201].includes((await streamQuery(damaged, alice.id, conversation.provider.channelId)).status));

    // B8 probe (records, does not assert): can a non-member read this channel on the built-in type?
    const asCarol = await streamQuery(tokens[carol.id].token, carol.id, conversation.provider.channelId);
    const carolBody = (await asCarol.json()) as { members?: unknown[]; message?: string };
    console.log(`B8 PROBE: stranger querying a friends' channel on type "messaging" -> HTTP ${asCarol.status}, members seen: ${carolBody.members?.length ?? 'none'}, message: ${carolBody.message ?? '-'}`);
  });

  test('B7: disconnect cuts both off at Stream, undo gives access and history back', async () => {
    const auth = app.get(AuthService);
    const sync = app.get(MembershipSyncService);
    const reg = async (name: string) => {
      const r = await auth.register({ name, email: `live7-${name}-${Date.now()}@test.local`, password: 'password123' });
      created.users.push(r.user.id);
      return { id: r.user.id, jwt: r.token, code: r.user.connectionCode };
    };
    const [alice, bob] = [await reg('Alice'), await reg('Bob')];
    assert.equal((await post(alice.jwt, '/connections', { connectionCode: bob.code })).status, 201);
    const tokenOf = async (p: { jwt: string }) => ((await (await post(p.jwt, '/chat/token')).json()) as { token: string }).token;
    const [aliceToken, bobToken] = [await tokenOf(alice), await tokenOf(bob)];
    const { provider: ref } = (await (await post(alice.jwt, '/chat/conversations', { peerId: bob.id })).json()) as { provider: { channelId: string } };
    created.channels.push(ref.channelId);
    const channelId = ref.channelId;
    const ok = (status: number) => [200, 201].includes(status);
    const send = (token: string, userId: string, text: string) =>
      fetch(`${STREAM}/channels/messaging/${channelId}/message?api_key=${key}&user_id=${userId}`, {
        method: 'POST',
        headers: { authorization: token, 'stream-auth-type': 'jwt', 'content-type': 'application/json' },
        body: JSON.stringify({ message: { text } }),
      });
    const read = async (token: string, userId: string) => {
      const res = await streamQuery(token, userId, channelId);
      const body = (await res.json()) as { messages?: { text: string }[] };
      return { status: res.status, texts: (body.messages ?? []).map((m) => m.text) };
    };

    // Friends: both can write and read.
    assert.ok(ok((await send(aliceToken, alice.id, 'hello before')).status));
    assert.deepEqual((await read(bobToken, bob.id)).texts, ['hello before']);

    // Disconnect: both lose access, and cannot send.
    assert.equal((await post(alice.jwt, `/connections/${bob.id}/disconnect`)).status, 201);
    await sync.idle();
    for (const [token, id] of [[aliceToken, alice.id], [bobToken, bob.id]]) {
      assert.equal((await read(token, id)).status, 403, 'removed member cannot read');
      assert.ok(!ok((await send(token, id, 'while disconnected')).status), 'removed member cannot send');
    }

    // Undo: access and the old history are back, and the message sent while disconnected never existed.
    assert.equal((await post(alice.jwt, `/connections/${bob.id}/undo-disconnect`)).status, 201);
    await sync.idle();
    const back = await read(aliceToken, alice.id);
    assert.ok(ok(back.status));
    assert.deepEqual(back.texts, ['hello before']);
    assert.ok(ok((await send(bobToken, bob.id, 'hello after')).status));
  });

  test('with the app\'s own default channel type, opening fails until B8 creates it', async () => {
    const real = createMessagingProvider({
      enabled: true,
      provider: 'stream',
      stream: { apiKey: key!, apiSecret: new Secret(secret!) },
      chatTokenTtlSeconds: 3600,
    });
    const error = await real.ensureChannel({ channelId: `live-b8-${Date.now()}`, memberIds: [], createdBy: 'consnow-system' }).catch((e) => e);
    console.log(`DEFAULT TYPE PROBE: ensureChannel on "consnow_dm" ->`, error instanceof Error ? error.message : 'worked');
  });
});
