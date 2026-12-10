/**
 * B2: the chat tables (docs/12_MESSAGING_TABLES.md), against a real PostgreSQL server.
 * Skipped unless TEST_DATABASE_URL points at a local server.
 */
import 'reflect-metadata';
import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { AuthService } from '../auth/auth.service';
import { databaseOptions } from '../database.config';
import { User } from '../entities/user.entity';
import { createTestDatabase, skipWithoutDatabase as skip } from './test-db';

const CHAT_TABLES = [
  'chat_conversation_members',
  'chat_conversations',
  'chat_messages',
  'chat_provider_users',
  'chat_read_state',
  'chat_webhook_inbox',
];

/** Entities as they were before chat: what production's schema was made from. */
const preChatEntities = () =>
  (databaseOptions().entities as (new () => unknown)[]).filter((e) => !e.name.startsWith('Chat'));

async function chatTables(ds: DataSource): Promise<string[]> {
  const r = await ds.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name LIKE 'chat\\_%' ORDER BY table_name`,
  );
  return r.map((x: { table_name: string }) => x.table_name);
}

let seq = 0;
async function makeUser(ds: DataSource): Promise<string> {
  const id = randomUUID();
  seq += 1;
  await ds.query(
    `INSERT INTO users (id, name, email, password_hash, connection_code) VALUES ($1, 'U', $2, 'x', $3)`,
    [id, `chat${seq}@example.test`, `H${String(seq).padStart(6, '0')}`],
  );
  return id;
}

const insertConversation = (ds: DataSource, low: string, high: string, channel: string = randomUUID()) => {
  const id = randomUUID();
  return ds
    .query(
      `INSERT INTO chat_conversations (id, user_low_id, user_high_id, provider, provider_channel_id)
       VALUES ($1, $2, $3, 'stream', $4)`,
      [id, low, high, channel],
    )
    .then(() => id);
};
const insertMember = (ds: DataSource, conversation: string, user: string) =>
  ds.query(
    `INSERT INTO chat_conversation_members (conversation_id, user_id, desired_member) VALUES ($1, $2, true)`,
    [conversation, user],
  );
const insertMessage = (ds: DataSource, conversation: string, sender: string, providerId: string = randomUUID()) =>
  ds.query(
    `INSERT INTO chat_messages (id, conversation_id, sender_id, provider_message_id, text, created_at, updated_at)
     VALUES (gen_random_uuid(), $1, $2, $3, 'hello', now(), now())`,
    [conversation, sender, providerId],
  );
const insertEvent = (ds: DataSource, eventId: string, status = 'pending') =>
  ds.query(
    `INSERT INTO chat_webhook_inbox (provider, event_id, event_type, payload, status)
     VALUES ('stream', $1, 'message.new', '{}', $2)`,
    [eventId, status],
  );

/** Two users (ids already in low/high order) with a conversation both belong to. */
async function pairWithChat(ds: DataSource) {
  const [low, high] = [await makeUser(ds), await makeUser(ds)].sort();
  const conversation = await insertConversation(ds, low, high);
  await insertMember(ds, conversation, low);
  await insertMember(ds, conversation, high);
  return { low, high, conversation };
}

const count = async (ds: DataSource, sql: string, params: unknown[] = []): Promise<number> =>
  (await ds.query(`SELECT count(*)::int AS n FROM ${sql}`, params))[0].n;

describe('chat tables migration (real PostgreSQL)', { skip }, () => {
  test('an empty database gets the six chat tables', async () => {
    const db = await createTestDatabase();
    try {
      await db.ds.runMigrations();
      assert.deepEqual(await chatTables(db.ds), CHAT_TABLES);
    } finally {
      await db.drop();
    }
  });

  test('on an existing database it adds the tables and leaves the rest alone', async () => {
    const db = await createTestDatabase({ entities: preChatEntities() });
    try {
      await db.ds.synchronize();
      const user = await makeUser(db.ds);
      const columns = () =>
        db.ds.query(
          `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name NOT LIKE 'chat\\_%' AND table_name <> 'migrations'
            ORDER BY table_name, column_name`,
        );
      // synchronize made the tables; the older migrations are written to cope with that
      await db.ds.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_connections_unordered_pair
        ON connections (LEAST(user_a_id, user_b_id), GREATEST(user_a_id, user_b_id))`);
      await db.ds.query(`CREATE TABLE migrations (id serial PRIMARY KEY, "timestamp" bigint NOT NULL, name varchar NOT NULL)`);
      await db.ds.query(`INSERT INTO migrations ("timestamp", name) VALUES
        (1762000000000, 'BaselineSchema1762000000000'), (1762156800000, 'CreateProfileViews1762156800000'),
        (1762300800000, 'ConnectRequests1762300800000'), (1763000000000, 'ApnsWake1763000000000'),
        (1764000000000, 'UniqueFriendshipPair1764000000000')`);
      const before = await columns();

      const ran = await db.ds.runMigrations();

      assert.deepEqual(ran.map((m) => m.name), ['ChatTables1765000000000']);
      assert.deepEqual(await chatTables(db.ds), CHAT_TABLES);
      assert.deepEqual(await columns(), before);
      assert.equal(await count(db.ds, 'users WHERE id = $1', [user]), 1);
    } finally {
      await db.drop();
    }
  });

  test('reverting removes only the chat tables, and it can be applied again', async () => {
    const db = await createTestDatabase();
    try {
      await db.ds.runMigrations();
      await makeUser(db.ds);
      await db.ds.undoLastMigration();
      assert.deepEqual(await chatTables(db.ds), []);
      assert.equal(await count(db.ds, 'users'), 1);
      await db.ds.runMigrations();
      assert.deepEqual(await chatTables(db.ds), CHAT_TABLES);
    } finally {
      await db.drop();
    }
  });

  test('the entities match what the migration creates', async () => {
    const db = await createTestDatabase();
    try {
      await db.ds.runMigrations();
      const entities = db.ds.entityMetadatas.map((m) => m.tableName).filter((t) => t.startsWith('chat_'));
      assert.deepEqual(entities.sort(), CHAT_TABLES);
      const diff = await db.ds.driver.createSchemaBuilder().log();
      const chatDiff = diff.upQueries.map((q) => q.query).filter((q) => q.includes('chat_'));
      assert.deepEqual(chatDiff, []);
    } finally {
      await db.drop();
    }
  });
});

describe('chat table rules (real PostgreSQL)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let ds: DataSource;
  before(async () => {
    db = await createTestDatabase();
    ds = db.ds;
    await ds.runMigrations();
  });
  after(async () => { await db?.drop(); });

  test('a pair must be stored low then high, and never with yourself', async () => {
    const [low, high] = [await makeUser(ds), await makeUser(ds)].sort();
    await assert.rejects(insertConversation(ds, high, low), /chk_chat_conversations_pair/);
    await assert.rejects(insertConversation(ds, low, low), /chk_chat_conversations_pair/);
  });

  test('one conversation per pair, one per provider channel', async () => {
    const { low, high } = await pairWithChat(ds);
    await assert.rejects(insertConversation(ds, low, high), /uq_chat_conversations_pair/);
    const [c, d] = [await makeUser(ds), await makeUser(ds)].sort();
    const [e, f] = [await makeUser(ds), await makeUser(ds)].sort();
    await insertConversation(ds, c, d, 'same-channel');
    await assert.rejects(insertConversation(ds, e, f, 'same-channel'), /uq_chat_conversations_channel/);
  });

  test('20 parallel inserts for one pair leave one conversation', async () => {
    const [low, high] = [await makeUser(ds), await makeUser(ds)].sort();
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => insertConversation(ds, low, high)));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await count(ds, 'chat_conversations WHERE user_low_id = $1', [low]), 1);
  });

  test('the same provider message is stored once, even when sent in parallel', async () => {
    const { low, conversation } = await pairWithChat(ds);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => insertMessage(ds, conversation, low, 'msg-1')),
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    await assert.rejects(insertMessage(ds, conversation, low, 'msg-1'), /uq_chat_messages_provider_id/);
  });

  test('only a member of the conversation can be a sender or have a read position', async () => {
    const { conversation } = await pairWithChat(ds);
    const stranger = await makeUser(ds);
    await assert.rejects(insertMessage(ds, conversation, stranger), /fk_chat_messages_member/);
    await assert.rejects(
      ds.query(`INSERT INTO chat_read_state (conversation_id, user_id) VALUES ($1, $2)`, [conversation, stranger]),
      /fk_chat_read_state_member/,
    );
  });

  test('a repeated webhook event is refused, and the status must be a known one', async () => {
    await insertEvent(ds, 'evt-1');
    await assert.rejects(insertEvent(ds, 'evt-1'), /uq_chat_webhook_inbox_event/);
    await assert.rejects(insertEvent(ds, 'evt-2', 'lost'), /chk_chat_webhook_inbox_status/);
  });

  test('a provider user id belongs to one user only', async () => {
    const [a, b] = [await makeUser(ds), await makeUser(ds)];
    const insert = (user: string) =>
      ds.query(`INSERT INTO chat_provider_users (user_id, provider, provider_user_id) VALUES ($1, 'stream', 'p-1')`, [user]);
    await insert(a);
    await assert.rejects(insert(b), /uq_chat_provider_users_provider_id/);
  });

  test('deleting an account removes that user\'s chats and nobody else\'s', async () => {
    const mine = await pairWithChat(ds);
    const other = await pairWithChat(ds);
    for (const chat of [mine, other]) {
      await insertMessage(ds, chat.conversation, chat.low);
      await insertMessage(ds, chat.conversation, chat.high);
      await ds.query(`INSERT INTO chat_read_state (conversation_id, user_id) VALUES ($1, $2)`, [chat.conversation, chat.high]);
      await ds.query(`INSERT INTO chat_provider_users (user_id, provider, provider_user_id) VALUES ($1::uuid, 'stream', $1::text)`, [chat.low]);
    }

    await new AuthService(ds.getRepository(User), new JwtService({ secret: 'test' })).deleteAccount(mine.low);

    const rows = async (conversation: string) => [
      await count(ds, 'chat_conversations WHERE id = $1', [conversation]),
      await count(ds, 'chat_conversation_members WHERE conversation_id = $1', [conversation]),
      await count(ds, 'chat_messages WHERE conversation_id = $1', [conversation]),
      await count(ds, 'chat_read_state WHERE conversation_id = $1', [conversation]),
    ];
    assert.deepEqual(await rows(mine.conversation), [0, 0, 0, 0]);
    assert.deepEqual(await rows(other.conversation), [1, 2, 2, 1]);
    assert.equal(await count(ds, 'chat_provider_users WHERE user_id = $1', [mine.low]), 0);
    assert.equal(await count(ds, 'chat_provider_users WHERE user_id = $1', [other.low]), 1);
  });
});
