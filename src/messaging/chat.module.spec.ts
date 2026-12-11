/** Chat code is loaded only when MESSAGING_ENABLED is true: flag off, nothing of B3 exists. */
import 'reflect-metadata';
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { ChatModule, messagingModules } from './chat.module';
import { MessagingModule } from './messaging.module';

const withFlag = (value: string | undefined) => {
  const saved = process.env.MESSAGING_ENABLED;
  if (value === undefined) delete process.env.MESSAGING_ENABLED;
  else process.env.MESSAGING_ENABLED = value;
  try {
    return messagingModules();
  } finally {
    if (saved === undefined) delete process.env.MESSAGING_ENABLED;
    else process.env.MESSAGING_ENABLED = saved;
  }
};

describe('which messaging modules the app loads', () => {
  for (const off of [undefined, 'false', ' False ', 'yes', '1', '']) {
    test(`flag ${JSON.stringify(off)}: only the config module, so a bad value still stops the boot there`, () => {
      assert.deepEqual(withFlag(off), [MessagingModule]);
    });
  }
  for (const on of ['true', ' TRUE ']) {
    test(`flag ${JSON.stringify(on)}: config module and chat module`, () => {
      assert.deepEqual(withFlag(on), [MessagingModule, ChatModule]);
    });
  }
});
