/**
 * Friendship integrity against a REAL PostgreSQL server (concurrency and constraints).
 *
 * Skipped unless TEST_DATABASE_URL points at a local server, e.g.
 *   TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres npm test
 * Each suite creates its own temporary database and drops it afterwards.
 */
import 'reflect-metadata';
import { test, describe, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { databaseOptions } from '../database.config';
import { ApnsWake1763000000000 } from '../migrations/1763000000000-ApnsWake';
import { UniqueFriendshipPair1764000000000 } from '../migrations/1764000000000-UniqueFriendshipPair';
import { Connection } from '../entities/connection.entity';
import { ConnectionRequest } from '../entities/connection-request.entity';
import { User } from '../entities/user.entity';
import { DailySteps } from '../entities/daily-steps.entity';
import { LastUnlock } from '../entities/last-unlock.entity';
import { ProfileView } from '../entities/profile-view.entity';
import { ConnectionEvent, ConnectionsService, UNDO_WINDOW_MS } from './connections.service';
import { ActivityService } from '../activity/activity.service';
import { StepsService } from '../steps/steps.service';
import { ProfileViewsService } from '../profile-views/profile-views.service';

// pg ships with the app (TypeORM driver) but has no type declarations installed.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as { Client: new (config: { connectionString: string }) => any };

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const skip = ADMIN_URL ? false : 'set TEST_DATABASE_URL to run';
const INDEX = 'uq_connections_unordered_pair';
/** Migrations that existed before this change; the base schema already contains them. */
const EARLIER = [
  [1762156800000, 'CreateProfileViews1762156800000'],
  [1762300800000, 'ConnectRequests1762300800000'],
  [1763000000000, 'ApnsWake1763000000000'],
] as const;
const ROUNDS = 20;

async function admin(sql: string) {
  const c = new Client({ connectionString: ADMIN_URL! });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

/** A fresh database shaped like production, with newer migrations NOT yet applied. */
async function createDatabase() {
  const url = new URL(ADMIN_URL!);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('TEST_DATABASE_URL must be a local server');
  }
  const name = `consnow_friendship_test_${randomBytes(5).toString('hex')}`;
  await admin(`CREATE DATABASE ${name}`);
  url.pathname = `/${name}`;
  const base = databaseOptions() as any;
  const ds = new DataSource({
    type: 'postgres',
    url: url.toString(),
    // The schema and migrations as they were when UniqueFriendshipPair was written (before chat)
    entities: base.entities.filter((e: { name: string }) => !e.name.startsWith('Chat')),
    migrations: [ApnsWake1763000000000, UniqueFriendshipPair1764000000000],
  });
  await ds.initialize();
  await ds.synchronize();
  await ds.query(`CREATE TABLE migrations (id serial PRIMARY KEY, "timestamp" bigint NOT NULL, name varchar NOT NULL)`);
  for (const [ts, n] of EARLIER) {
    await ds.query(`INSERT INTO migrations ("timestamp", name) VALUES ($1, $2)`, [ts, n]);
  }
  return {
    ds,
    url: url.toString(),
    drop: async () => {
      await ds.destroy();
      await admin(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}

let seq = 0;
async function makeUser(ds: DataSource, name = 'User') {
  const n = ++seq;
  return ds.getRepository(User).save(
    ds.getRepository(User).create({
      name: `${name}${n}`,
      email: `u${n}@test.local`,
      passwordHash: 'x',
      connectionCode: `C${String(n).padStart(6, '0')}`,
      sharingEnabled: true,
    }),
  );
}

const rowsFor = (ds: DataSource, a: string, b: string): Promise<any[]> =>
  ds.query(
    `SELECT * FROM connections
      WHERE (user_a_id = $1 AND user_b_id = $2) OR (user_a_id = $2 AND user_b_id = $1)
      ORDER BY created_at`,
    [a, b],
  );
const openRequests = (ds: DataSource, a: string, b: string): Promise<any[]> =>
  ds.query(
    `SELECT * FROM connection_requests WHERE status = 'pending'
       AND ((from_user_id = $1 AND to_user_id = $2) OR (from_user_id = $2 AND to_user_id = $1))`,
    [a, b],
  );
const flush = () => new Promise((r) => setTimeout(r, 20));
const failures = (r: PromiseSettledResult<unknown>[]) =>
  r.flatMap((x) => (x.status === 'rejected' ? [String(x.reason?.message ?? x.reason)] : []));

describe('friendship integrity (real PostgreSQL)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createDatabase>>;
  let ds: DataSource;
  let svc: ConnectionsService;
  let activity: ActivityService;
  let steps: StepsService;
  let views: ProfileViewsService;
  let events: ConnectionEvent[];

  before(async () => {
    db = await createDatabase();
    ds = db.ds;
    await ds.runMigrations();
  });
  after(async () => { await db?.drop(); });

  beforeEach(async () => {
    await ds.query('TRUNCATE users, connections, connection_requests, daily_steps, last_unlock, profile_views CASCADE');
    svc = new ConnectionsService(ds.getRepository(Connection), ds.getRepository(User), ds.getRepository(ConnectionRequest));
    activity = new ActivityService(ds.getRepository(LastUnlock), ds.getRepository(Connection), ds.getRepository(User));
    steps = new StepsService(ds.getRepository(DailySteps), ds.getRepository(User), svc);
    views = new ProfileViewsService(ds.getRepository(ProfileView), svc);
    events = [];
    svc.onEvent((e) => { events.push(e); });
  });

  const pair = async () => [await makeUser(ds, 'A'), await makeUser(ds, 'B')] as const;
  const connected = async () => {
    const [a, b] = await pair();
    await svc.createConnection(a.id, b.connectionCode);
    await flush();
    events.length = 0;
    return [a, b] as const;
  };
  const disconnected = async () => {
    const [a, b] = await connected();
    await svc.disconnect(a.id, b.id);
    await flush();
    events.length = 0;
    return [a, b] as const;
  };
  const stateOf = async (me: string) => ((await svc.getConnections(me, true)) as any[])[0]?.state;
  const ageDisconnect = (a: string, b: string, ms: number) =>
    ds.query(
      `UPDATE connections SET disconnected_at = now() - ($3::int * interval '1 millisecond')
        WHERE (user_a_id = $1 AND user_b_id = $2) OR (user_a_id = $2 AND user_b_id = $1)`,
      [a, b, ms],
    );
  const assertActiveOnce = async (a: string, b: string) => {
    const rows = await rowsFor(ds, a, b);
    assert.deepEqual(rows.map((r) => r.status), ['active']);
  };

  test('01 normal connection', async () => {
    const [a, b] = await pair();
    const r: any = await svc.createConnection(a.id, b.connectionCode.toLowerCase());
    await flush();
    assert.equal(r.peer.id, b.id);
    await assertActiveOnce(a.id, b.id);
    assert.equal(await stateOf(a.id), 'connected');
    assert.equal(await stateOf(b.id), 'connected');
    assert.deepEqual(events.map((e) => [e.userId, e.type, e.peerName]), [[b.id, 'connected', a.name]]);
  });

  test('02 reverse-order connection returns the same friendship', async () => {
    const [a, b] = await pair();
    const first: any = await svc.createConnection(a.id, b.connectionCode);
    const second: any = await svc.createConnection(b.id, a.connectionCode);
    await flush();
    assert.equal(second.id, first.id);
    await assertActiveOnce(a.id, b.id);
    assert.equal(events.length, 1);
  });

  test('03 simultaneous connection from both sides creates one friendship', async () => {
    const pairs = [];
    for (let i = 0; i < ROUNDS; i++) pairs.push(await pair());
    const results = await Promise.allSettled(
      pairs.flatMap(([a, b]) => [svc.createConnection(a.id, b.connectionCode), svc.createConnection(b.id, a.connectionCode)]),
    );
    await flush();
    assert.deepEqual(failures(results), []);
    for (const [a, b] of pairs) await assertActiveOnce(a.id, b.id);
    assert.equal(events.filter((e) => e.type === 'connected').length, ROUNDS);
  });

  test('04a duplicate connect-by-code calls are idempotent', async () => {
    const pairs = [];
    for (let i = 0; i < ROUNDS; i++) pairs.push(await pair());
    const results = await Promise.allSettled(
      pairs.flatMap(([a, b]) => Array.from({ length: 5 }, () => svc.createConnection(a.id, b.connectionCode))),
    );
    await flush();
    assert.deepEqual(failures(results), []);
    for (const [a, b] of pairs) await assertActiveOnce(a.id, b.id);
    assert.equal(events.length, ROUNDS);
  });

  test('04b duplicate Connect taps create one open request', async () => {
    const [a, b] = await disconnected();
    const results = await Promise.all(Array.from({ length: 8 }, () => svc.requestConnect(b.id, a.id)));
    await flush();
    assert.equal((await openRequests(ds, a.id, b.id)).length, 1);
    assert.equal(new Set(results.map((r: any) => r.requestId)).size, 1);
    assert.equal(events.filter((e) => e.type === 'request_received').length, 1);
  });

  test('04c both tap Connect at once -> connected, nothing left open', async () => {
    for (let i = 0; i < 10; i++) {
      const [a, b] = await disconnected();
      const results = await Promise.allSettled([svc.requestConnect(a.id, b.id), svc.requestConnect(b.id, a.id)]);
      assert.deepEqual(failures(results), []);
      await assertActiveOnce(a.id, b.id);
      assert.equal((await openRequests(ds, a.id, b.id)).length, 0);
    }
  });

  test('04d both re-enter codes at once after a disconnect -> same row reactivated', async () => {
    for (let i = 0; i < 10; i++) {
      const [a, b] = await disconnected();
      const [{ id }] = await rowsFor(ds, a.id, b.id);
      const results = await Promise.allSettled([
        svc.createConnection(a.id, b.connectionCode),
        svc.createConnection(b.id, a.connectionCode),
      ]);
      assert.deepEqual(failures(results), []);
      await assertActiveOnce(a.id, b.id);
      assert.equal((await rowsFor(ds, a.id, b.id))[0].id, id);
      assert.equal((await openRequests(ds, a.id, b.id)).length, 0);
    }
  });

  test('05a simultaneous acceptance of one request is applied once', async () => {
    const [a, b] = await disconnected();
    const req: any = await svc.requestConnect(b.id, a.id);
    await flush();
    events.length = 0;
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => svc.acceptRequest(a.id, req.requestId)));
    await flush();
    assert.deepEqual(failures(results), []);
    await assertActiveOnce(a.id, b.id);
    assert.equal(events.filter((e) => e.type === 'request_accepted').length, 1);
  });

  test('05b accept racing decline ends in one consistent outcome', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = await disconnected();
      const req: any = await svc.requestConnect(b.id, a.id);
      await Promise.allSettled([svc.acceptRequest(a.id, req.requestId), svc.declineRequest(a.id, req.requestId)]);
      const [row] = await rowsFor(ds, a.id, b.id);
      const [{ status }] = await ds.query('SELECT status FROM connection_requests WHERE id = $1', [req.requestId]);
      assert.ok(
        (status === 'accepted' && row.status === 'active') || (status === 'declined' && row.status === 'revoked'),
        `request ${status}, connection ${row.status}`,
      );
    }
  });

  test('05c accept racing cancel ends in one consistent outcome', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = await disconnected();
      const req: any = await svc.requestConnect(b.id, a.id);
      await Promise.allSettled([svc.acceptRequest(a.id, req.requestId), svc.cancelRequest(b.id, req.requestId)]);
      const [row] = await rowsFor(ds, a.id, b.id);
      const [{ status }] = await ds.query('SELECT status FROM connection_requests WHERE id = $1', [req.requestId]);
      assert.ok(
        (status === 'accepted' && row.status === 'active') || (status === 'cancelled' && row.status === 'revoked'),
        `request ${status}, connection ${row.status}`,
      );
    }
  });

  test('06 disconnect is immediate for both and closes open requests', async () => {
    const [a, b] = await connected();
    const r = await svc.disconnect(b.id, a.id); // reverse order of creation
    await flush();
    assert.ok(r.undoUntil);
    assert.equal(await stateOf(a.id), 'disconnected');
    assert.equal(await stateOf(b.id), 'disconnected');
    assert.equal((await svc.getConnections(a.id)).length, 0);
    assert.equal(events.filter((e) => e.type === 'disconnected').length, 2);
  });

  test('07 undo within 15 seconds restores the same row', async () => {
    const [a, b] = await disconnected();
    const [{ id }] = await rowsFor(ds, a.id, b.id);
    await ageDisconnect(a.id, b.id, UNDO_WINDOW_MS - 2000);
    assert.equal((await svc.undoDisconnect(a.id, b.id)).state, 'connected');
    await assertActiveOnce(a.id, b.id);
    const [row] = await rowsFor(ds, a.id, b.id);
    assert.equal(row.id, id);
    assert.equal(row.disconnected_by, null);
  });

  test('08 undo after expiry is refused', async () => {
    const [a, b] = await disconnected();
    await ageDisconnect(a.id, b.id, UNDO_WINDOW_MS + 1000);
    await assert.rejects(svc.undoDisconnect(a.id, b.id), (e: any) => e.getStatus() === 409);
    assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
  });

  test('09a duplicate concurrent undo is applied once', async () => {
    const [a, b] = await disconnected();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => svc.undoDisconnect(a.id, b.id)));
    await flush();
    assert.deepEqual(failures(results), []);
    await assertActiveOnce(a.id, b.id);
    assert.equal(events.filter((e) => e.type === 'connected').length, 2);
  });

  test('09b only the person who disconnected can undo', async () => {
    const [a, b] = await disconnected();
    await assert.rejects(svc.undoDisconnect(b.id, a.id));
    assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
  });

  test('09c undo is void once the other side has disconnected too', async () => {
    const [a, b] = await disconnected();
    const r = await svc.disconnect(b.id, a.id); // b's screen was stale
    assert.equal(r.undoUntil, null);
    await assert.rejects(svc.undoDisconnect(a.id, b.id));
    await assert.rejects(svc.undoDisconnect(b.id, a.id));
    assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
  });

  test('09d undo is void once my follow-up request was declined', async () => {
    const [a, b] = await disconnected();
    const req: any = await svc.requestConnect(a.id, b.id);
    await svc.declineRequest(b.id, req.requestId);
    await assert.rejects(svc.undoDisconnect(a.id, b.id));
    assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
  });

  test('09e undo racing the other side disconnecting never ends connected', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = await disconnected();
      await Promise.allSettled([svc.undoDisconnect(a.id, b.id), svc.disconnect(b.id, a.id)]);
      assert.equal((await rowsFor(ds, a.id, b.id))[0].status, 'revoked');
      assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
    }
  });

  test('10 disconnect then reconnect by request reuses the row', async () => {
    const [a, b] = await disconnected();
    const [{ id }] = await rowsFor(ds, a.id, b.id);
    await ageDisconnect(a.id, b.id, 60_000);
    const again: any = await svc.createConnection(b.id, a.connectionCode);
    assert.equal(again.state, 'request_sent', 'a code must not silently reconnect');
    assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
    await svc.acceptRequest(a.id, again.requestId);
    await assertActiveOnce(a.id, b.id);
    assert.equal((await rowsFor(ds, a.id, b.id))[0].id, id);
    assert.equal((await svc.disconnect(a.id, b.id)).state, 'disconnected');
  });

  test('11a both disconnect at once: both succeed and neither can undo it', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = await connected();
      const results = await Promise.allSettled([svc.disconnect(a.id, b.id), svc.disconnect(b.id, a.id)]);
      assert.deepEqual(failures(results), []);
      const undo = await Promise.allSettled([svc.undoDisconnect(a.id, b.id), svc.undoDisconnect(b.id, a.id)]);
      assert.equal(failures(undo).length, 2);
      assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
    }
  });

  test('11b duplicate disconnect by one side happens once', async () => {
    const [a, b] = await connected();
    const results = await Promise.all(Array.from({ length: 6 }, () => svc.disconnect(a.id, b.id)));
    await flush();
    assert.equal(results.filter((r) => r.undoUntil).length, 1);
    assert.equal(events.length, 2);
    assert.equal((await svc.undoDisconnect(a.id, b.id)).state, 'connected');
  });

  test('12a hasActiveConnection ignores order and fails closed', async () => {
    const [a, b] = await connected();
    const c = await makeUser(ds, 'C');
    assert.equal(await svc.hasActiveConnection(a.id, b.id), true);
    assert.equal(await svc.hasActiveConnection(b.id, a.id), true);
    assert.equal(await svc.hasActiveConnection(a.id, c.id), false);
    assert.equal(await svc.hasActiveConnection(a.id, a.id), false);
    assert.equal(await svc.hasActiveConnection(a.id, ''), false);
    assert.equal(await svc.hasActiveConnection(a.id, undefined as any), false);
    await svc.disconnect(a.id, b.id);
    assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
    assert.equal(await svc.hasActiveConnection(b.id, a.id), false);
    await ds.query(`UPDATE connections SET status = 'pending'`);
    assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
  });

  /** Data that predates the unique index: A->B still active, B->A revoked. */
  const withLegacyDuplicate = async (fn: (a: User, b: User) => Promise<void>) => {
    const found: any[] = await ds.query('SELECT indexdef FROM pg_indexes WHERE indexname = $1', [INDEX]);
    await ds.query(`DROP INDEX IF EXISTS ${INDEX}`);
    try {
      const [a, b] = await pair();
      await ds.query(`INSERT INTO connections (user_a_id, user_b_id, status) VALUES ($1, $2, 'active')`, [a.id, b.id]);
      await ds.query(`INSERT INTO connections (user_a_id, user_b_id, status) VALUES ($1, $2, 'revoked')`, [b.id, a.id]);
      await fn(a, b);
    } finally {
      await ds.query('TRUNCATE connections, connection_requests');
      if (found[0]) await ds.query(found[0].indexdef);
    }
  };

  test('12b conflicting duplicate rows authorise nothing', async () => {
    await withLegacyDuplicate(async (a, b) => {
      await ds.query(`INSERT INTO profile_views (viewer_id, owner_id) VALUES ($1, $2)`, [a.id, b.id]);
      assert.equal(await svc.hasActiveConnection(a.id, b.id), false);
      assert.equal(await svc.hasActiveConnection(b.id, a.id), false);
      assert.equal(await activity.areConnected(a.id, b.id), false);
      assert.deepEqual(await activity.getPeerIds(a.id), []);
      assert.deepEqual(await activity.getStepBroadcastTargets(b.id), []);
      assert.deepEqual(await views.listViewers(b.id), []);
      assert.equal((await svc.getConnections(a.id)).length, 0);
      const list = (await svc.getConnections(a.id, true)) as any[];
      assert.deepEqual(list.map((r) => r.state), ['disconnected']);
    });
  });

  test('12c disconnect on conflicting duplicates leaves nothing active and offers no undo', async () => {
    await withLegacyDuplicate(async (a, b) => {
      const r = await svc.disconnect(b.id, a.id);
      assert.equal(r.undoUntil, null);
      assert.deepEqual((await rowsFor(ds, a.id, b.id)).map((x) => x.status), ['revoked', 'revoked']);
      await assert.rejects(svc.undoDisconnect(b.id, a.id));
    });
  });

  test('13 step-sharing authorization follows the friendship', async () => {
    const [a, b] = await connected();
    const date = new Date().toISOString().slice(0, 10);
    await steps.syncSteps(b.id, { date, stepCount: 1234 } as any);
    assert.equal((await steps.getPeerSteps(a.id, b.id, date)).stepCount, 1234);
    await svc.disconnect(b.id, a.id);
    await assert.rejects(steps.getPeerSteps(a.id, b.id, date), (e: any) => e.getStatus() === 403);
    await assert.rejects(steps.getPeerSteps(b.id, a.id, date), (e: any) => e.getStatus() === 403);
    await svc.undoDisconnect(b.id, a.id);
    assert.equal((await steps.getPeerSteps(a.id, b.id, date)).stepCount, 1234);
    await ds.getRepository(User).update(b.id, { sharingEnabled: false });
    await assert.rejects(steps.getPeerSteps(a.id, b.id, date), (e: any) => e.getStatus() === 403);
  });

  test('14 activity and profile-view authorization follow the friendship', async () => {
    const [a, b] = await connected();
    assert.equal(await activity.areConnected(b.id, a.id), true);
    assert.deepEqual(await activity.getPeerIds(a.id), [b.id]);
    assert.deepEqual(await activity.getPeerIds(b.id), [a.id]);
    assert.deepEqual(await activity.getStepBroadcastTargets(a.id), [b.id]);
    assert.equal((await views.recordView(a.id, b.id)).recorded, true);
    assert.equal((await views.listViewers(b.id)).length, 1);
    await svc.disconnect(a.id, b.id);
    assert.equal(await activity.areConnected(b.id, a.id), false);
    assert.deepEqual(await activity.getPeerIds(a.id), []);
    assert.deepEqual(await activity.getStepBroadcastTargets(a.id), []);
    await assert.rejects(views.recordView(a.id, b.id), (e: any) => e.getStatus() === 403);
    assert.deepEqual(await views.listViewers(b.id), []);
  });

  test('15a the database itself allows one row per unordered pair under concurrency', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const [a, b] = await pair();
      const insert = (x: string, y: string) =>
        ds.query(`INSERT INTO connections (user_a_id, user_b_id, status) VALUES ($1, $2, 'active')`, [x, y]);
      const results = await Promise.allSettled([insert(a.id, b.id), insert(b.id, a.id), insert(b.id, a.id), insert(a.id, b.id)]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.driverError?.code, '23505');
      assert.equal((await rowsFor(ds, a.id, b.id)).length, 1);
    }
  });

  test('15b the unique index survives a TypeORM synchronize', async () => {
    await ds.synchronize();
    const r = await ds.query('SELECT 1 FROM pg_indexes WHERE indexname = $1', [INDEX]);
    assert.equal(r.length, 1);
  });

  test('16 a burst larger than the connection pool does not deadlock', { timeout: 30_000 }, async () => {
    const [a, b] = await connected();
    const ops = Array.from({ length: 60 }, (_, i) => {
      const [x, y] = i % 2 ? [a, b] : [b, a];
      return i % 3 === 0 ? svc.disconnect(x.id, y.id) : i % 3 === 1 ? svc.requestConnect(x.id, y.id) : svc.createConnection(x.id, y.connectionCode);
    });
    const results = await Promise.allSettled(ops);
    assert.deepEqual(failures(results), []);
    const rows = await rowsFor(ds, a.id, b.id);
    assert.equal(rows.length, 1);
    assert.ok((await openRequests(ds, a.id, b.id)).length <= 1);
    if (rows[0].status === 'active') assert.equal((await openRequests(ds, a.id, b.id)).length, 0);
  });
});

describe('unique friendship migration (real PostgreSQL)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createDatabase>>;
  before(async () => { db = await createDatabase(); });
  after(async () => { await db?.drop(); });

  const hasIndex = async () =>
    (await db.ds.query('SELECT 1 FROM pg_indexes WHERE indexname = $1', [INDEX])).length === 1;
  const snapshot = () => db.ds.query('SELECT * FROM connections ORDER BY id');

  test('refuses to run over duplicates and changes nothing; applies and reverts cleanly otherwise', async () => {
    const a = await makeUser(db.ds, 'A');
    const b = await makeUser(db.ds, 'B');
    const c = await makeUser(db.ds, 'C');
    const insert = (x: User, y: User, status: string) =>
      db.ds.query(`INSERT INTO connections (user_a_id, user_b_id, status) VALUES ($1, $2, $3)`, [x.id, y.id, status]);
    await insert(a, b, 'active');
    await insert(b, a, 'revoked');
    await insert(a, c, 'revoked');
    const beforeRows = await snapshot();

    const client = new Client({ connectionString: db.url });
    await client.connect();
    const report: any = await client.query(
      readFileSync(join(__dirname, '../../scripts/report-duplicate-friendships.sql'), 'utf8'),
    );
    await client.end();
    const selects = report.filter((r: any) => r.command === 'SELECT');
    assert.equal(Number(selects[0].rows[0].duplicate_pairs), 1);
    assert.deepEqual(selects[1].rows.map((r: any) => r.status).sort(), ['active', 'revoked']);

    await assert.rejects(db.ds.runMigrations(), /1 duplicated friendship pair/);
    assert.deepEqual(await snapshot(), beforeRows);
    assert.equal(await hasIndex(), false);

    // Stands in for the manual cleanup an operator would approve.
    await db.ds.query(`DELETE FROM connections WHERE user_a_id = $1 AND user_b_id = $2`, [b.id, a.id]);
    const kept = await snapshot();
    await db.ds.runMigrations();
    assert.equal(await hasIndex(), true);
    assert.deepEqual(await snapshot(), kept);
    await assert.rejects(insert(c, a, 'active'));

    await db.ds.undoLastMigration();
    assert.equal(await hasIndex(), false);
    assert.deepEqual(await snapshot(), kept);
    await db.ds.runMigrations();
    assert.equal(await hasIndex(), true);
  });
});
