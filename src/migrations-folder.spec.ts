/**
 * The app loads EVERY file in src/migrations (dist/migrations) at boot, through the glob in
 * database.config.ts. Anything else there (a test, a helper) would be imported in production.
 * Found on 10 Dec: baseline.postgres.spec.ts had been put there and printed test output at boot.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

test('src/migrations holds only migration files', () => {
  const files = readdirSync(join(__dirname, 'migrations'));
  // only .ts/.js files are loaded by the glob (so .gitkeep is fine)
  const strays = files.filter((f) => /\.(ts|js)$/.test(f) && !/^\d{13}-[A-Za-z]+\.ts$/.test(f));
  assert.deepEqual(strays, []);
});
