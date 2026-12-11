/**
 * LIVE tests against the real Stream development app ("consnow-dev").
 *
 * They run only when ALL of these are set, otherwise they are skipped (and must be reported
 * as "not run"):
 *   STREAM_LIVE_TESTS=consnow-dev   an explicit "yes, this is the development app"
 *   STREAM_API_KEY, STREAM_API_SECRET   the development app's keys, from the local .env
 *
 * Never point them at the production app. Run with:  node --env-file=.env ...
 * Test users and channels get random ids and are deleted at the end.
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Secret } from '../messaging.config';
import { ProviderError } from './messaging-provider';
import { runProviderContract } from './messaging-provider.contract';
import { StreamMessagingProvider } from './stream-messaging.provider';

const key = process.env.STREAM_API_KEY;
const secret = process.env.STREAM_API_SECRET;
const enabled = process.env.STREAM_LIVE_TESTS === 'consnow-dev' && !!key && !!secret;
const skip = enabled ? false : 'set STREAM_LIVE_TESTS=consnow-dev and the development keys to run';

if (enabled) {
  // The final channel type "consnow_dm" is created in step B8; until then the built-in one is used.
  runProviderContract('Stream (live)', async () => ({
    provider: new StreamMessagingProvider({ apiKey: key!, apiSecret: new Secret(secret!), channelType: 'messaging' }),
  }));
} else {
  describe('Stream (live): provider contract', { skip }, () => test('contract', () => undefined));
}

describe('Stream (live): failures', { skip }, () => {
  test('a wrong secret is refused, not retried', async () => {
    const p = new StreamMessagingProvider({ apiKey: key!, apiSecret: new Secret('wrong-secret-value'), channelType: 'messaging' });
    const error = await p.upsertUser({ id: 'live-wrong-secret', name: 'X' }).catch((e) => e);
    assert.ok(error instanceof ProviderError && error.kind === 'rejected');
  });

  test('a one second token is accepted by Stream, then refused after it expires', { timeout: 30_000 }, async () => {
    const p = new StreamMessagingProvider({ apiKey: key!, apiSecret: new Secret(secret!), channelType: 'messaging' });
    const id = `live-token-${Date.now()}`;
    await p.upsertUser({ id, name: 'Token Test' });
    try {
      const { token } = await p.createUserToken(id, 2);
      // Ask Stream, as the app would, who we are. Plain HTTP, so only the provider file uses the library.
      const ask = () =>
        fetch(`https://chat.stream-io-api.com/users?api_key=${key}&payload=${encodeURIComponent(JSON.stringify({ filter_conditions: { id } }))}`, {
          headers: { Authorization: token, 'stream-auth-type': 'jwt' },
        });
      assert.equal((await ask()).status, 200);
      await new Promise((r) => setTimeout(r, 4000));
      assert.equal((await ask()).status, 401);
    } finally {
      await p.deleteUser(id);
    }
  });
});
