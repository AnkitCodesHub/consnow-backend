// Integration test: real Nest dependency injection, no mocks. Proves the module wires the
// config into the container and that a misconfigured server refuses to start.
import 'reflect-metadata';
import { test, describe, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { NestFactory } from '@nestjs/core';
import { MessagingModule, MESSAGING_CONFIG } from './messaging.module';
import type { MessagingConfig } from './messaging.config';

const VARS = ['MESSAGING_ENABLED', 'MESSAGING_PROVIDER', 'STREAM_API_KEY', 'STREAM_API_SECRET', 'CHAT_TOKEN_TTL_SECONDS'];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  for (const k of VARS) delete process.env[k];
});
afterEach(() => {
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('MessagingModule', () => {
  test('boots with messaging off and exposes { enabled: false }', async () => {
    const app = await NestFactory.createApplicationContext(MessagingModule, { logger: false });
    try {
      const cfg = app.get<MessagingConfig>(MESSAGING_CONFIG);
      assert.deepEqual(cfg, { enabled: false });
    } finally {
      await app.close();
    }
  });

  test('boots with messaging on when Stream settings are present', async () => {
    Object.assign(process.env, { MESSAGING_ENABLED: 'true', STREAM_API_KEY: 'k', STREAM_API_SECRET: 's' });
    const app = await NestFactory.createApplicationContext(MessagingModule, { logger: false });
    try {
      const cfg = app.get<MessagingConfig>(MESSAGING_CONFIG);
      assert.equal(cfg.enabled, true);
    } finally {
      await app.close();
    }
  });

  test('refuses to boot when messaging is on but the secret is missing', async () => {
    Object.assign(process.env, { MESSAGING_ENABLED: 'true', STREAM_API_KEY: 'k' });
    await assert.rejects(
      NestFactory.createApplicationContext(MessagingModule, { logger: false, abortOnError: false }),
      /STREAM_API_SECRET/,
    );
  });
});
