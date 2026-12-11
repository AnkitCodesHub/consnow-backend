/**
 * The contract every chat provider must keep, written once and run against each provider
 * (the in-memory fake always, Stream only when the live switch is on).
 *
 * If the fake and Stream ever behave differently on one of these points, a test here fails,
 * so the fast fake can be trusted when other code is tested against it.
 *
 * Every test makes its own users and channels with random ids and removes them at the end,
 * so it is safe to run against a shared development account.
 */
import { after, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MessagingProvider, ProviderError } from './messaging-provider';

export interface ContractTarget {
  provider: MessagingProvider;
  /** Called once when the tests are over (close connections, etc.). */
  close?: () => Promise<void>;
}

/** A unique id for this test run, short enough for the provider's 64 character limit. */
const uid = (prefix: string) => `${prefix}-${randomBytes(6).toString('hex')}`;

/** Asserts the call is refused for a wrong request (not a temporary problem). */
const rejected = (promise: Promise<unknown>) =>
  assert.rejects(promise, (e: unknown) => e instanceof ProviderError && e.kind === 'rejected' && !e.retryable);

/** Reads the claims of a JWT without checking its signature (the tests only look inside it). */
function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

export function runProviderContract(label: string, start: () => Promise<ContractTarget>): void {
  describe(`${label}: provider contract`, () => {
    let target: ContractTarget;
    let provider: MessagingProvider;
    // Everything the tests create, deleted at the end. This also exercises the delete calls.
    const users: string[] = [];
    const channels: string[] = [];

    const newUser = async (name = 'Test User') => {
      const id = uid('u');
      users.push(id);
      await provider.upsertUser({ id, name });
      return id;
    };
    const newChannel = async (memberIds: string[]) => {
      const channelId = uid('c');
      channels.push(channelId);
      await provider.ensureChannel({ channelId, memberIds, createdBy: 'consnow-system' });
      return channelId;
    };

    // The first test starts the provider; `after` tidies up.
    test('starts', async () => {
      target = await start();
      provider = target.provider;
    });
    after(async () => {
      for (const c of channels) await provider?.deleteChannel(c).catch(() => undefined);
      for (const u of users) await provider?.deleteUser(u).catch(() => undefined);
      await target?.close?.();
    });

    describe('users', () => {
      test('creating the same user twice is fine', async () => {
        const id = await newUser();
        await provider.upsertUser({ id, name: 'Renamed' });
      });

      test('20 identical creates at the same moment are all fine', async () => {
        const id = uid('u');
        users.push(id);
        const results = await Promise.allSettled(Array.from({ length: 20 }, () => provider.upsertUser({ id, name: 'Same' })));
        assert.deepEqual(results.filter((r) => r.status === 'rejected'), []);
      });

      test('emoji, right-to-left text and a 100 character name are accepted', async () => {
        for (const name of ['Sam 👋🏽', 'مرحبا بالعالم', 'x'.repeat(100), '名前']) await newUser(name);
      });

      test('a bad id or name is refused', async () => {
        for (const id of ['', ' ', 'has space', 'a'.repeat(65), 'semi;colon', "quote'", 'ünïcode', '\u0000']) {
          await rejected(provider.upsertUser({ id, name: 'X' }));
        }
        for (const name of ['', '   ', 'x'.repeat(101), '😀'.repeat(101)]) {
          await rejected(provider.upsertUser({ id: uid('u'), name }));
        }
        await rejected(provider.upsertUser({ id: 123 as unknown as string, name: 'X' }));
      });
    });

    describe('tokens', () => {
      test('a token names the user and expires when promised', async () => {
        const id = await newUser();
        const before = Math.floor(Date.now() / 1000);
        const { token, expiresAt } = await provider.createUserToken(id, 3600);
        const claims = claimsOf(token);
        assert.equal(claims.user_id, id);
        assert.ok(Math.abs((claims.exp as number) - (before + 3600)) <= 5);
        assert.equal(Math.floor(expiresAt.getTime() / 1000), claims.exp);
      });

      test('a lifetime outside 1 to 86,400 whole seconds is refused', async () => {
        const id = await newUser();
        for (const ttl of [0, -1, 1.5, 86_401, Number.NaN, Infinity, '60' as unknown as number]) {
          await rejected(provider.createUserToken(id, ttl));
        }
      });

      test('a token for a bad user id is refused', async () => {
        await rejected(provider.createUserToken('', 60));
        await rejected(provider.createUserToken('a b', 60));
      });
    });

    describe('channels', () => {
      test('a channel can be made, and made again', async () => {
        const [a, b] = [await newUser(), await newUser()];
        const channelId = await newChannel([a, b]);
        await provider.ensureChannel({ channelId, memberIds: [a, b], createdBy: 'consnow-system' });
      });

      test('20 identical creates at the same moment are all fine', async () => {
        const [a, b] = [await newUser(), await newUser()];
        const channelId = uid('c');
        channels.push(channelId);
        const results = await Promise.allSettled(
          Array.from({ length: 20 }, () => provider.ensureChannel({ channelId, memberIds: [a, b], createdBy: 'consnow-system' })),
        );
        assert.deepEqual(results.filter((r) => r.status === 'rejected'), []);
      });

      test('the creator does not have to exist beforehand', async () => {
        const [a, b] = [await newUser(), await newUser()];
        const channelId = uid('c');
        channels.push(channelId);
        const creator = uid('creator');
        users.push(creator);
        await provider.ensureChannel({ channelId, memberIds: [a, b], createdBy: creator });
      });

      test('a member who does not exist is refused', async () => {
        const a = await newUser();
        await rejected(provider.ensureChannel({ channelId: uid('c'), memberIds: [a, uid('ghost')], createdBy: 'consnow-system' }));
      });

      test('a bad channel id, an empty or oversized member list is refused', async () => {
        const a = await newUser();
        await rejected(provider.ensureChannel({ channelId: 'bad id', memberIds: [a], createdBy: 'consnow-system' }));
        await rejected(provider.ensureChannel({ channelId: uid('c'), memberIds: [], createdBy: 'consnow-system' }));
        await rejected(
          provider.ensureChannel({ channelId: uid('c'), memberIds: Array.from({ length: 101 }, (_, i) => `u${i}`), createdBy: 'consnow-system' }),
        );
      });
    });

    describe('members', () => {
      test('adding someone twice is fine; an empty list does nothing', async () => {
        const [a, b, c] = [await newUser(), await newUser(), await newUser()];
        const channelId = await newChannel([a, b]);
        await provider.addMembers(channelId, [c]);
        await provider.addMembers(channelId, [c]);
        await provider.addMembers(channelId, []);
      });

      test('adding to a channel that does not exist, or a user that does not exist, is refused', async () => {
        const [a, b] = [await newUser(), await newUser()];
        const channelId = await newChannel([a, b]);
        await rejected(provider.addMembers(uid('missing'), [a]));
        await rejected(provider.addMembers(channelId, [uid('ghost')]));
      });

      test('removing a member, a non-member, or from a missing channel is fine', async () => {
        const [a, b, c] = [await newUser(), await newUser(), await newUser()];
        const channelId = await newChannel([a, b]);
        await provider.removeMembers(channelId, [a]);
        await provider.removeMembers(channelId, [a]);
        await provider.removeMembers(channelId, [c]);
        await provider.removeMembers(uid('missing'), [a]);
      });

      test('someone removed can be added back', async () => {
        const [a, b] = [await newUser(), await newUser()];
        const channelId = await newChannel([a, b]);
        await provider.removeMembers(channelId, [a, b]);
        await provider.addMembers(channelId, [a, b]);
      });

      test('add and remove in a fast loop end without an error', async () => {
        const [a, b] = [await newUser(), await newUser()];
        const channelId = await newChannel([a, b]);
        for (let i = 0; i < 10; i++) {
          await Promise.all([provider.removeMembers(channelId, [a]), provider.addMembers(channelId, [a])]);
        }
      });
    });

    describe('deleting', () => {
      test('deleting a channel twice, or one that never existed, is fine; it is then gone', async () => {
        const [a, b] = [await newUser(), await newUser()];
        const channelId = await newChannel([a, b]);
        await provider.deleteChannel(channelId);
        await provider.deleteChannel(channelId);
        await provider.deleteChannel(uid('never'));
        await rejected(provider.addMembers(channelId, [a]));
      });

      test('deleting a user twice is fine; a deleted user can no longer join a channel', async () => {
        const [a, b] = [await newUser(), await newUser()];
        await provider.deleteUser(b);
        await provider.deleteUser(b);
        await provider.deleteUser(uid('never'));
        await rejected(provider.ensureChannel({ channelId: uid('c'), memberIds: [a, b], createdBy: 'consnow-system' }));
      });
    });
  });
}
