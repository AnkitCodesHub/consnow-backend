import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { loadMessagingConfig, Secret } from './messaging.config';

const KEY = 'test-api-key';
const SECRET = 's3cr3t-value-that-must-never-leak';

/** Env with messaging switched on and everything required present. */
function enabledEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { MESSAGING_ENABLED: 'true', STREAM_API_KEY: KEY, STREAM_API_SECRET: SECRET, ...extra };
}

/** Runs fn, expects it to throw, returns the error message. */
function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e: any) {
    return String(e?.message ?? e);
  }
  assert.fail('expected an error');
}

describe('MESSAGING_ENABLED flag', () => {
  test('unset means messaging is off, and no Stream settings are needed', () => {
    assert.deepEqual(loadMessagingConfig({}), { enabled: false });
  });

  test('"false" means off', () => {
    assert.deepEqual(loadMessagingConfig({ MESSAGING_ENABLED: 'false' }), { enabled: false });
  });

  test('off ignores Stream settings, so a disabled server holds no secret', () => {
    const cfg = loadMessagingConfig({ MESSAGING_ENABLED: 'false', STREAM_API_KEY: KEY, STREAM_API_SECRET: SECRET });
    assert.deepEqual(cfg, { enabled: false });
  });

  test('case and surrounding spaces are tolerated ("TRUE", " true ")', () => {
    assert.equal(loadMessagingConfig(enabledEnv({ MESSAGING_ENABLED: 'TRUE' })).enabled, true);
    assert.equal(loadMessagingConfig(enabledEnv({ MESSAGING_ENABLED: ' true ' })).enabled, true);
    assert.equal(loadMessagingConfig({ MESSAGING_ENABLED: ' False ' }).enabled, false);
  });

  for (const bad of ['yes', '1', 'on', 'enabled', '']) {
    test(`an unclear value (${JSON.stringify(bad)}) stops the server instead of guessing`, () => {
      const msg = errorOf(() => loadMessagingConfig({ MESSAGING_ENABLED: bad }));
      assert.match(msg, /MESSAGING_ENABLED/);
    });
  }
});

describe('when enabled', () => {
  test('valid settings give a Stream config with a 1 h token lifetime by default', () => {
    const cfg = loadMessagingConfig(enabledEnv());
    assert.equal(cfg.enabled, true);
    if (!cfg.enabled) return;
    assert.equal(cfg.provider, 'stream');
    assert.equal(cfg.stream.apiKey, KEY);
    assert.ok(cfg.stream.apiSecret instanceof Secret);
    assert.equal(cfg.stream.apiSecret.reveal(), SECRET);
    assert.equal(cfg.chatTokenTtlSeconds, 3600);
  });

  test('a missing secret stops the server and names the variable', () => {
    const msg = errorOf(() => loadMessagingConfig(enabledEnv({ STREAM_API_SECRET: undefined })));
    assert.match(msg, /STREAM_API_SECRET/);
  });

  test('a missing key stops the server and names the variable', () => {
    const msg = errorOf(() => loadMessagingConfig(enabledEnv({ STREAM_API_KEY: undefined })));
    assert.match(msg, /STREAM_API_KEY/);
  });

  test('all problems are reported at once, not one deploy at a time', () => {
    const msg = errorOf(() =>
      loadMessagingConfig({ MESSAGING_ENABLED: 'true', CHAT_TOKEN_TTL_SECONDS: 'abc' }),
    );
    assert.match(msg, /STREAM_API_KEY/);
    assert.match(msg, /STREAM_API_SECRET/);
    assert.match(msg, /CHAT_TOKEN_TTL_SECONDS/);
  });

  test('a whitespace-only secret counts as missing (copy-paste accident)', () => {
    const msg = errorOf(() => loadMessagingConfig(enabledEnv({ STREAM_API_SECRET: '   ' })));
    assert.match(msg, /STREAM_API_SECRET/);
  });

  test('stray spaces or a trailing newline around the key and secret are removed', () => {
    const cfg = loadMessagingConfig(enabledEnv({ STREAM_API_KEY: ` ${KEY}\n`, STREAM_API_SECRET: `${SECRET}\n` }));
    if (!cfg.enabled) return assert.fail('expected enabled');
    assert.equal(cfg.stream.apiKey, KEY);
    assert.equal(cfg.stream.apiSecret.reveal(), SECRET);
  });

  test('MESSAGING_PROVIDER defaults to stream; an unknown provider stops the server', () => {
    const cfg = loadMessagingConfig(enabledEnv({ MESSAGING_PROVIDER: 'stream' }));
    assert.equal(cfg.enabled && cfg.provider, 'stream');
    const msg = errorOf(() => loadMessagingConfig(enabledEnv({ MESSAGING_PROVIDER: 'sendbird' })));
    assert.match(msg, /MESSAGING_PROVIDER/);
  });

  test('CHAT_TOKEN_TTL_SECONDS accepts whole seconds from 300 to 86400', () => {
    for (const ok of ['300', '600', '86400']) {
      const cfg = loadMessagingConfig(enabledEnv({ CHAT_TOKEN_TTL_SECONDS: ok }));
      assert.equal(cfg.enabled && cfg.chatTokenTtlSeconds, Number(ok));
    }
  });

  for (const bad of ['abc', '0', '-5', '299', '86401', '3600.5', '1e4', '']) {
    test(`CHAT_TOKEN_TTL_SECONDS=${JSON.stringify(bad)} stops the server`, () => {
      const msg = errorOf(() => loadMessagingConfig(enabledEnv({ CHAT_TOKEN_TTL_SECONDS: bad })));
      assert.match(msg, /CHAT_TOKEN_TTL_SECONDS/);
    });
  }
});

describe('the secret never leaks', () => {
  test('error messages never contain the secret value', () => {
    const msg = errorOf(() => loadMessagingConfig(enabledEnv({ CHAT_TOKEN_TTL_SECONDS: 'abc' })));
    assert.match(msg, /CHAT_TOKEN_TTL_SECONDS/); // the real validation error, not some other failure
    assert.ok(!msg.includes(SECRET));
  });

  test('logging or serialising the config shows [redacted], not the secret', () => {
    const cfg = loadMessagingConfig(enabledEnv());
    assert.ok(!JSON.stringify(cfg).includes(SECRET));
    assert.ok(!inspect(cfg, { depth: 10 }).includes(SECRET));
    assert.ok(!`${(cfg as any).stream.apiSecret}`.includes(SECRET));
    assert.match(JSON.stringify(cfg), /\[redacted\]/);
  });
});

describe('damaged key or secret (copy-paste accidents)', () => {
  const damaged: [string, string][] = [
    ['wrapped in double quotes', '"abc123"'],
    ['wrapped in single quotes', "'abc123'"],
    ['a space in the middle', 'abc 123'],
    ['two lines pasted together', 'abc123\ndef456'],
    ['a null byte', 'abc\u0000123'],
    ['an invisible zero-width space', 'abc​123'],
    ['non-latin text', 'абв123'],
  ];
  for (const name of ['STREAM_API_KEY', 'STREAM_API_SECRET']) {
    for (const [label, value] of damaged) {
      test(`${name} with ${label} stops the server without echoing it`, () => {
        const msg = errorOf(() => loadMessagingConfig(enabledEnv({ [name]: value })));
        assert.match(msg, new RegExp(name));
        assert.ok(!msg.includes(value));
      });
    }
  }
});

describe('a value pasted into the wrong variable', () => {
  for (const name of ['MESSAGING_ENABLED', 'MESSAGING_PROVIDER', 'CHAT_TOKEN_TTL_SECONDS']) {
    test(`a secret in ${name} is not printed`, () => {
      const msg = errorOf(() => loadMessagingConfig(enabledEnv({ [name]: SECRET })));
      assert.match(msg, new RegExp(name));
      assert.ok(!msg.includes(SECRET));
    });
  }
});
