import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Secret } from '../messaging.config';
import { createMessagingProvider } from './create-provider';
import { StreamMessagingProvider } from './stream-messaging.provider';

describe('choosing the provider from the settings', () => {
  test('"stream" gives the Stream provider', () => {
    const provider = createMessagingProvider({
      enabled: true,
      provider: 'stream',
      stream: { apiKey: 'k', apiSecret: new Secret('s') },
      chatTokenTtlSeconds: 3600,
    });
    assert.ok(provider instanceof StreamMessagingProvider);
  });

  test('with chat switched off there is no provider, and asking for one is a mistake', () => {
    assert.throws(() => createMessagingProvider({ enabled: false }), /MESSAGING_ENABLED/);
  });
});
