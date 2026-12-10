/**
 * P3: baseline migration. A schema must be reproducible from migrations alone
 * (POSTMORTEM #6), and the baseline must change nothing on a production-shaped database.
 *
 * Skipped unless TEST_DATABASE_URL points at a local server, e.g.
 *   TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npm test
 * Each test creates its own temporary database and drops it afterwards.
 */
import 'reflect-metadata';
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DataSource, MigrationInterface } from 'typeorm';
import { databaseOptions } from '../database.config';
import { BaselineSchema1762000000000 } from '../migrations/1762000000000-BaselineSchema';

// pg ships with the app (TypeORM driver) but has no type declarations installed.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as { Client: new (config: { connectionString: string }) => any };

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const skip = ADMIN_URL ? false : 'set TEST_DATABASE_URL to run';
const BASELINE = 'BaselineSchema1762000000000';
const EXPECTED_MIGRATIONS = [
  BASELINE,
  'CreateProfileViews1762156800000',
  'ConnectRequests1762300800000',
  'ApnsWake1763000000000',
  'UniqueFriendshipPair1764000000000',
  'ChatTables1765000000000',
];
const BASE_TABLES = ['users', 'connections', 'daily_steps', 'last_unlock'];

async function admin(sql: string) {
  const c = new Client({ connectionString: ADMIN_URL! });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

async function createDatabase({ preChat = false } = {}) {
  const url = new URL(ADMIN_URL!);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('TEST_DATABASE_URL must be a local server');
  }
  const name = `consnow_baseline_test_${randomBytes(5).toString('hex')}`;
  await admin(`CREATE DATABASE ${name}`);
  url.pathname = `/${name}`;
  const base = databaseOptions() as any;
  const ds = new DataSource({
    type: 'postgres',
    url: url.toString(),
    // preChat: what production's tables were made from, before the ChatTables migration
    entities: preChat ? base.entities.filter((e: { name: string }) => !e.name.startsWith('Chat')) : base.entities,
    migrations: base.migrations,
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

/**
 * Everything about the schema that a client could notice, as sorted text lines.
 * `only` limits it to some tables (the migration-made connection_requests and profile_views
 * differ from synchronize in default function and PK name; that drift predates P3).
 */
async function snapshot(ds: DataSource, only?: string[]): Promise<string[]> {
  const cols = await ds.query(
    `SELECT table_name, column_name, data_type, character_maximum_length AS len,
            is_nullable, column_default
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name <> 'migrations'`,
  );
  const idx = await ds.query(
    `SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename <> 'migrations'`,
  );
  const cons = await ds.query(
    `SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace
        AND conrelid::regclass::text <> 'migrations'`,
  );
  const keep = (name: string) => !only || only.includes(name);
  return [
    ...cols.filter((c: any) => keep(c.table_name)).map((c: any) => `col ${c.table_name}.${c.column_name} ${c.data_type}(${c.len}) null=${c.is_nullable} default=${c.column_default}`),
    ...idx.filter((i: any) => keep(i.tablename)).map((i: any) => `idx ${i.tablename}.${i.indexname} ${i.indexdef}`),
    ...cons.filter((c: any) => keep(c.tbl)).map((c: any) => `con ${c.tbl}.${c.conname} ${c.def}`),
  ].sort();
}

async function tables(ds: DataSource): Promise<string[]> {
  const r = await ds.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`);
  return r.map((x: any) => x.table_name).sort();
}

describe('baseline migration (real PostgreSQL)', { skip }, () => {
  test('an empty database boots from migrations alone', async () => {
    const db = await createDatabase();
    try {
      await db.ds.runMigrations();
      const t = await tables(db.ds);
      for (const name of [...BASE_TABLES, 'connection_requests', 'profile_views']) {
        assert.ok(t.includes(name), `table ${name} missing: ${t.join(',')}`);
      }
      const done = await db.ds.query(`SELECT name FROM migrations ORDER BY "timestamp"`);
      assert.deepEqual(done.map((m: any) => m.name), EXPECTED_MIGRATIONS);
    } finally {
      await db.drop();
    }
  });

  test('the four base tables made by migrations match the entities (what production has)', async () => {
    const fromMigrations = await createDatabase();
    const fromEntities = await createDatabase({ preChat: true });
    try {
      await fromMigrations.ds.runMigrations();
      await fromEntities.ds.synchronize();
      // the expression index is created by a migration only; synchronize cannot describe it
      await fromEntities.ds.runMigrations();
      assert.deepEqual(await snapshot(fromMigrations.ds, BASE_TABLES), await snapshot(fromEntities.ds, BASE_TABLES));
    } finally {
      await fromMigrations.drop();
      await fromEntities.drop();
    }
  });

  test('running the migrations a second time changes nothing', async () => {
    const db = await createDatabase();
    try {
      await db.ds.runMigrations();
      const before = await snapshot(db.ds);
      assert.deepEqual(await db.ds.runMigrations(), []);
      assert.deepEqual(await snapshot(db.ds), before);
    } finally {
      await db.drop();
    }
  });

  test('on a production-shaped database the baseline changes nothing and keeps the data', async () => {
    const db = await createDatabase({ preChat: true });
    try {
      // production: tables made long ago by synchronize, older migrations already recorded
      await db.ds.synchronize();
      await db.ds.query(`CREATE TABLE IF NOT EXISTS migrations (id serial PRIMARY KEY, "timestamp" bigint NOT NULL, name varchar NOT NULL)`);
      for (const [ts, n] of [
        [1762156800000, 'CreateProfileViews1762156800000'],
        [1762300800000, 'ConnectRequests1762300800000'],
        [1763000000000, 'ApnsWake1763000000000'],
        [1764000000000, 'UniqueFriendshipPair1764000000000'],
      ] as const) {
        await db.ds.query(`INSERT INTO migrations ("timestamp", name) VALUES ($1, $2)`, [ts, n]);
      }
      // the unique index that UniqueFriendshipPair created
      await db.ds.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_connections_unordered_pair ON connections (LEAST(user_a_id, user_b_id), GREATEST(user_a_id, user_b_id))`);
      await db.ds.query(
        `INSERT INTO users (id, name, email, password_hash, connection_code) VALUES (gen_random_uuid(), 'Real', 'real@example.test', 'x', 'ABCD1234')`,
      );
      const before = await snapshot(db.ds);

      const ran = await db.ds.runMigrations();

      assert.deepEqual(ran.map((m) => m.name), [BASELINE, 'ChatTables1765000000000']);
      const existing = [...new Set(before.map((line) => line.split(' ')[1].split('.')[0]))];
      assert.deepEqual(await snapshot(db.ds, existing), before);
      const rows = await db.ds.query(`SELECT email FROM users`);
      assert.deepEqual(rows.map((r: any) => r.email), ['real@example.test']);
    } finally {
      await db.drop();
    }
  });

  test('reverting the baseline never drops the base tables', async () => {
    const db = await createDatabase();
    try {
      await db.ds.runMigrations();
      await db.ds.query(
        `INSERT INTO users (id, name, email, password_hash, connection_code) VALUES (gen_random_uuid(), 'Real', 'real@example.test', 'x', 'ABCD1234')`,
      );
      const baseline: MigrationInterface = new BaselineSchema1762000000000();
      const q = db.ds.createQueryRunner();
      try { await baseline.down(q); } finally { await q.release(); }
      const t = await tables(db.ds);
      for (const name of BASE_TABLES) assert.ok(t.includes(name), `${name} was dropped`);
      assert.equal((await db.ds.query(`SELECT count(*)::int AS n FROM users`))[0].n, 1);
    } finally {
      await db.drop();
    }
  });
});
