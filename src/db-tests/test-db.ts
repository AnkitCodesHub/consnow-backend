/** Throwaway databases on a local PostgreSQL server, for the tests in this folder. */
import { randomBytes } from 'node:crypto';
import { DataSource, DataSourceOptions } from 'typeorm';
import { databaseOptions } from '../database.config';

// pg ships with the app (TypeORM driver) but has no type declarations installed.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as { Client: new (config: { connectionString: string }) => any };

const ADMIN_URL = process.env.TEST_DATABASE_URL;

/** Tests that need a database are skipped unless TEST_DATABASE_URL is set. */
export const skipWithoutDatabase = ADMIN_URL ? false : 'set TEST_DATABASE_URL to run';

async function admin(sql: string) {
  const c = new Client({ connectionString: ADMIN_URL! });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

/** A new empty database. `overrides` replaces parts of the app's own options. */
export async function createTestDatabase(overrides: { entities?: DataSourceOptions['entities'] } = {}) {
  const url = new URL(ADMIN_URL!);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('TEST_DATABASE_URL must be a local server');
  }
  const name = `consnow_test_${randomBytes(5).toString('hex')}`;
  await admin(`CREATE DATABASE ${name}`);
  url.pathname = `/${name}`;
  const base = databaseOptions();
  const ds = new DataSource({
    type: 'postgres',
    url: url.toString(),
    entities: overrides.entities ?? base.entities,
    migrations: base.migrations,
    extra: { max: 20 },
  });
  await ds.initialize();
  return {
    ds,
    drop: async () => {
      await ds.destroy();
      await admin(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}
