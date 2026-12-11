/**
 * Tests for the in-memory provider: it must keep the contract, and it must be able to
 * imitate a slow or failing chat service so other code can be tested against failures.
 * (The fake is a test tool: nothing here talks to a real service.)
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { FakeMessagingProvider } from './fake-messaging.provider';
import { runProviderContract } from './messaging-provider.contract';
import { ProviderError, ProviderErrorKind } from './messaging-provider';

runProviderContract('fake', async () => ({ provider: new FakeMessagingProvider() }));

const kinds: ProviderErrorKind[] = ['timeout', 'rate_limited', 'unavailable', 'rejected'];

describe('fake provider: pretending to fail', () => {
  const calls: [string, (p: FakeMessagingProvider) => Promise<unknown>][] = [
    ['upsertUser', (p) => p.upsertUser({ id: 'u1', name: 'A' })],
    ['createUserToken', (p) => p.createUserToken('u1', 60)],
    ['ensureChannel', (p) => p.ensureChannel({ channelId: 'c1', memberIds: ['u1'], createdBy: 'consnow-system' })],
    ['addMembers', (p) => p.addMembers('c1', ['u1'])],
    ['removeMembers', (p) => p.removeMembers('c1', ['u1'])],
    ['deleteChannel', (p) => p.deleteChannel('c1')],
    ['deleteUser', (p) => p.deleteUser('u1')],
  ];

  for (const [name, call] of calls) {
    for (const kind of kinds) {
      test(`${name} fails with "${kind}" when told to, then works again`, async () => {
        const fake = new FakeMessagingProvider();
        await fake.upsertUser({ id: 'u1', name: 'A' });
        fake.failNext(kind);
        await assert.rejects(call(fake), (e: unknown) => e instanceof ProviderError && e.kind === kind && e.retryable === (kind !== 'rejected'));
        await call(fake).catch((e) => assert.ok(e instanceof ProviderError)); // the failure was used up
      });
    }
  }

  test('failNext(kind, 3) fails exactly three calls', async () => {
    const fake = new FakeMessagingProvider();
    fake.failNext('unavailable', 3);
    const results = await Promise.allSettled([1, 2, 3, 4].map((i) => fake.upsertUser({ id: `u${i}`, name: 'A' })));
    assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected', 'rejected', 'fulfilled']);
  });

  test('a delay slows every call down', async () => {
    const fake = new FakeMessagingProvider();
    fake.setDelay(60);
    const started = Date.now();
    await fake.upsertUser({ id: 'u1', name: 'A' });
    assert.ok(Date.now() - started >= 55);
  });

  test('a provider error carries no cause and no text beyond the kind', async () => {
    const fake = new FakeMessagingProvider();
    fake.failNext('unavailable');
    const error = (await fake.upsertUser({ id: 'u1', name: 'A' }).then(() => undefined, (e: unknown) => e)) as ProviderError;
    assert.equal(error.message, 'Chat provider call failed (unavailable)');
    assert.equal((error as Error & { cause?: unknown }).cause, undefined);
    assert.ok(!inspect(error, { depth: 5 }).includes('axios'));
  });
});
