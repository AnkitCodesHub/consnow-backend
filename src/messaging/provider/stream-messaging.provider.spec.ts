/**
 * Tests for the Stream provider that need no network and no keys. Where a stand-in replaces
 * Stream's client it is marked "stand-in"; the one test that uses the real library signs a
 * token locally with a made-up secret.
 * The live tests against the real development app are in stream-messaging.live.spec.ts.
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Secret } from '../messaging.config';
import { ProviderError } from './messaging-provider';
import { StreamClientLike, StreamMessagingProvider, toProviderError } from './stream-messaging.provider';

const SECRET = 'SENTINEL-secret-value-9f2c';
const TOKEN = 'SENTINEL.token.value';

/** Stand-in for Stream's client that records what was asked and answers from a script. */
function standIn(script: Partial<Record<string, (...args: any[]) => unknown>> = {}) {
  const calls: [string, unknown[]][] = [];
  const record = (name: string, fallback: unknown) => (...args: unknown[]) => {
    calls.push([name, args]);
    return script[name] ? script[name]!(...args) : fallback;
  };
  const channel = (...args: unknown[]) => {
    calls.push(['channel', args]);
    return {
      create: record('create', Promise.resolve({})),
      addMembers: record('addMembers', Promise.resolve({})),
      removeMembers: record('removeMembers', Promise.resolve({})),
      delete: record('deleteChannel', Promise.resolve({})),
    };
  };
  const client = {
    upsertUser: record('upsertUser', Promise.resolve({})),
    createToken: record('createToken', 'tok'),
    deleteUser: record('deleteUser', Promise.resolve({})),
    channel,
  } as unknown as StreamClientLike;
  return { client, calls };
}
const provider = (client: StreamClientLike, extra: Record<string, unknown> = {}) =>
  new StreamMessagingProvider({ apiKey: 'key', apiSecret: new Secret(SECRET), client, ...extra });
const names = (calls: [string, unknown[]][]) => calls.map(([n]) => n);

describe('turning Stream failures into provider errors', () => {
  const cases: [string, unknown, string, boolean][] = [
    ['HTTP 429', { status: 429 }, 'rate_limited', true],
    ['HTTP 500', { status: 500 }, 'unavailable', true],
    ['HTTP 503', { response: { status: 503 } }, 'unavailable', true],
    ['HTTP 400', { status: 400 }, 'rejected', false],
    ['HTTP 401 (wrong key or secret)', { status: 401 }, 'rejected', false],
    ['HTTP 403', { status: 403 }, 'rejected', false],
    ['HTTP 404', { status: 404 }, 'rejected', false],
    ['request timed out', { code: 'ECONNABORTED', message: 'timeout of 5000ms exceeded' }, 'timeout', true],
    ['socket timed out', { code: 'ETIMEDOUT' }, 'timeout', true],
    ['connection refused', { code: 'ECONNREFUSED' }, 'unavailable', true],
    ['host not found', { code: 'ENOTFOUND' }, 'unavailable', true],
    ['connection reset', { code: 'ECONNRESET' }, 'unavailable', true],
    ['something unknown', new Error('boom'), 'unavailable', true],
    ['not even an error', 'a string', 'unavailable', true],
    ['nothing', undefined, 'unavailable', true],
  ];
  for (const [label, error, kind, retryable] of cases) {
    test(`${label} becomes "${kind}"`, () => {
      const result = toProviderError(error);
      assert.equal(result.kind, kind);
      assert.equal(result.retryable, retryable);
    });
  }

  test('an error that is already a provider error is passed on unchanged', () => {
    const original = new ProviderError('rate_limited', 429);
    assert.equal(toProviderError(original), original);
  });

  test('the HTTP status is kept, and nothing else of the original error', () => {
    const e = toProviderError({ status: 503, message: `secret ${SECRET}`, config: { headers: { Authorization: TOKEN } } });
    assert.equal(e.status, 503);
    const everything = `${e.message} ${JSON.stringify(e)} ${inspect(e, { depth: 8 })} ${e.stack}`;
    assert.ok(!everything.includes(SECRET));
    assert.ok(!everything.includes(TOKEN));
  });
});

describe('Stream provider with a stand-in client', () => {
  test('a failure shows neither the secret nor the token the library put in its error', async () => {
    const { client } = standIn({
      upsertUser: () => Promise.reject(Object.assign(new Error(`bad ${SECRET}`), { status: 401, config: { headers: { Authorization: TOKEN } } })),
    });
    const error = await provider(client).upsertUser({ id: 'u1', name: 'A' }).catch((e) => e);
    assert.ok(error instanceof ProviderError);
    assert.equal(error.kind, 'rejected');
    assert.ok(!`${error.message} ${inspect(error, { depth: 8 })}`.includes(SECRET));
    assert.ok(!`${error.message} ${inspect(error, { depth: 8 })}`.includes(TOKEN));
  });

  test('a call that never answers ends in a "timeout" at the time limit', async () => {
    const { client } = standIn({ upsertUser: () => new Promise(() => undefined) });
    const started = Date.now();
    const error = await provider(client, { timeoutMs: 80 }).upsertUser({ id: 'u1', name: 'A' }).catch((e) => e);
    assert.ok(error instanceof ProviderError && error.kind === 'timeout');
    assert.ok(Date.now() - started < 1500);
  });

  test('the token request passes an expiry (and issue time) to the library', async () => {
    const { client, calls } = standIn({ createToken: () => 'signed.token' });
    const before = Math.floor(Date.now() / 1000);
    const { token, expiresAt } = await provider(client).createUserToken('u1', 600);
    assert.equal(token, 'signed.token');
    const [, [userId, exp, iat]] = calls.find(([n]) => n === 'createToken')!;
    assert.equal(userId, 'u1');
    assert.ok(Math.abs((exp as number) - (before + 600)) <= 2);
    assert.ok(Math.abs((iat as number) - before) <= 2);
    assert.equal(Math.floor(expiresAt.getTime() / 1000), exp);
  });

  test('making a channel: creator first, then the channel with its type, members and creator, then members', async () => {
    const { client, calls } = standIn();
    await provider(client, { channelType: 'messaging' }).ensureChannel({ channelId: 'c1', memberIds: ['a', 'b', 'a'], createdBy: 'consnow-system' });
    assert.deepEqual(names(calls), ['upsertUser', 'channel', 'create', 'addMembers']);
    assert.deepEqual(calls[1][1], ['messaging', 'c1', { members: ['a', 'b'], created_by_id: 'consnow-system' }]);
    assert.deepEqual(calls[3][1], [['a', 'b']]);
  });

  test('the channel type is "consnow_dm" unless told otherwise', async () => {
    const { client, calls } = standIn();
    await provider(client).ensureChannel({ channelId: 'c1', memberIds: ['a'], createdBy: 'consnow-system' });
    assert.equal((calls.find(([n]) => n === 'channel')![1] as unknown[])[0], 'consnow_dm');
  });

  test('the system user is created once per provider, not on every channel', async () => {
    const { client, calls } = standIn();
    const p = provider(client);
    await p.ensureChannel({ channelId: 'c1', memberIds: ['a'], createdBy: 'consnow-system' });
    await p.ensureChannel({ channelId: 'c2', memberIds: ['a'], createdBy: 'consnow-system' });
    assert.equal(calls.filter(([n]) => n === 'upsertUser').length, 1);
  });

  test('"not found" is fine when removing members, deleting a channel or deleting a user, but not when adding', async () => {
    const missing = () => Promise.reject({ status: 404 });
    const { client } = standIn({ removeMembers: missing, deleteChannel: missing, deleteUser: missing, addMembers: missing });
    const p = provider(client);
    await p.removeMembers('c1', ['a']);
    await p.deleteChannel('c1');
    await p.deleteUser('a');
    await assert.rejects(p.addMembers('c1', ['a']), (e: unknown) => e instanceof ProviderError && e.kind === 'rejected');
  });

  test('bad input is refused before anything is sent', async () => {
    const { client, calls } = standIn();
    const p = provider(client);
    await assert.rejects(p.upsertUser({ id: 'bad id', name: 'A' }), ProviderError);
    await assert.rejects(p.createUserToken('u1', 0), ProviderError);
    await assert.rejects(p.addMembers('c1', ['bad id']), ProviderError);
    assert.deepEqual(calls, []);
  });

  test('empty member lists send nothing', async () => {
    const { client, calls } = standIn();
    await provider(client).addMembers('c1', []);
    await provider(client).removeMembers('c1', []);
    assert.deepEqual(calls, []);
  });

  test('deleting a user also removes the chats that user was in, for good', async () => {
    const { client, calls } = standIn();
    await provider(client).deleteUser('u1');
    assert.deepEqual(calls[0], ['deleteUser', ['u1', { hard_delete: true, mark_messages_deleted: true, delete_conversation_channels: true }]]);
  });
});

describe('Stream provider with the real library (no network)', () => {
  test('signs a token locally that names the user and expires on time', async () => {
    const p = new StreamMessagingProvider({ apiKey: 'dummy-key', apiSecret: new Secret('dummy-secret-not-real') });
    const before = Math.floor(Date.now() / 1000);
    const { token, expiresAt } = await p.createUserToken('user-1', 900);
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(claims.user_id, 'user-1');
    assert.ok(Math.abs(claims.exp - (before + 900)) <= 2);
    assert.equal(Math.floor(expiresAt.getTime() / 1000), claims.exp);
  });

  test('a service address nobody listens on gives a retryable error, quickly', { timeout: 20_000 }, async () => {
    const p = new StreamMessagingProvider({ apiKey: 'dummy-key', apiSecret: new Secret('dummy-secret-not-real'), timeoutMs: 1500, baseUrl: 'http://127.0.0.1:1' });
    const started = Date.now();
    const error = await p.upsertUser({ id: 'u1', name: 'A' }).catch((e) => e);
    assert.ok(error instanceof ProviderError && error.retryable);
    assert.ok(Date.now() - started < 8000);
    assert.ok(!`${error.message} ${inspect(error, { depth: 8 })}`.includes('dummy-secret-not-real'));
  });
});

describe('Stream stays behind the provider', () => {
  test('only stream-messaging.provider.ts imports the Stream library', () => {
    const root = join(__dirname, '..', '..');
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => {
        const full = join(dir, f);
        return statSync(full).isDirectory() ? files(full) : full.endsWith('.ts') ? [full] : [];
      });
    const offenders = files(root).filter(
      (f) => /from\s+['"]stream-chat['"]|require\(['"]stream-chat['"]\)/.test(readFileSync(f, 'utf8')) && !f.endsWith('stream-messaging.provider.ts'),
    );
    assert.deepEqual(offenders, []);
  });
});
