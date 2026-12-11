/**
 * B3: who may chat, and the one conversation per pair. Real PostgreSQL, real friendship
 * code (ConnectionsService) to set the states up. Skipped unless TEST_DATABASE_URL is set.
 */
import 'reflect-metadata';
import { test, describe, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { AuthService } from '../auth/auth.service';
import { ConnectionsService } from '../connections/connections.service';
import { createTestDatabase, skipWithoutDatabase as skip } from '../db-tests/test-db';
import { Connection } from '../entities/connection.entity';
import { ConnectionRequest } from '../entities/connection-request.entity';
import { User } from '../entities/user.entity';
import { ChatPolicyService } from './chat-policy.service';
import { ConversationsService } from './conversations.service';
import { ChatConversation } from './entities/chat-conversation.entity';

const ROUNDS = 5;
let seq = 0;

describe('chat policy and conversations (real PostgreSQL)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let ds: DataSource;
  let friends: ConnectionsService;
  let policy: ChatPolicyService;
  let conversations: ConversationsService;

  before(async () => {
    db = await createTestDatabase();
    ds = db.ds;
    await ds.runMigrations();
  });
  after(async () => { await db?.drop(); });

  beforeEach(() => {
    friends = new ConnectionsService(ds.getRepository(Connection), ds.getRepository(User), ds.getRepository(ConnectionRequest));
    policy = new ChatPolicyService(ds.getRepository(Connection));
    conversations = new ConversationsService(ds.getRepository(ChatConversation), policy);
  });

  async function makeUser(): Promise<User> {
    seq += 1;
    return ds.getRepository(User).save(
      ds.getRepository(User).create({
        name: `U${seq}`,
        email: `policy${seq}@test.local`,
        passwordHash: 'x',
        connectionCode: `P${String(seq).padStart(6, '0')}`,
        sharingEnabled: true,
      }),
    );
  }
  /** Two users who are connected friends. */
  async function friendPair(): Promise<[User, User]> {
    const [a, b] = [await makeUser(), await makeUser()];
    await friends.createConnection(a.id, b.connectionCode);
    return [a, b];
  }
  const chatRows = async (a: string, b: string) => {
    const [low, high] = [a, b].sort();
    return {
      conversations: await ds.query(`SELECT * FROM chat_conversations WHERE user_low_id = $1 AND user_high_id = $2`, [low, high]),
      members: await ds.query(
        `SELECT m.* FROM chat_conversation_members m JOIN chat_conversations c ON c.id = m.conversation_id
          WHERE c.user_low_id = $1 AND c.user_high_id = $2 ORDER BY m.user_id`,
        [low, high],
      ),
    };
  };
  const forbidden = (p: Promise<unknown>) => assert.rejects(p, ForbiddenException);

  describe('canChat', () => {
    test('connected friends may chat, whichever side asks', async () => {
      const [a, b] = await friendPair();
      assert.equal(await policy.canChat(a.id, b.id), true);
      assert.equal(await policy.canChat(b.id, a.id), true);
    });

    test('a stranger may not', async () => {
      const [a, b] = [await makeUser(), await makeUser()];
      assert.equal(await policy.canChat(a.id, b.id), false);
    });

    test('yourself, an unknown user, and nothing at all may not', async () => {
      const [a] = await friendPair();
      assert.equal(await policy.canChat(a.id, a.id), false);
      assert.equal(await policy.canChat(a.id, randomUUID()), false);
      assert.equal(await policy.canChat(a.id, ''), false);
      assert.equal(await policy.canChat(undefined as unknown as string, a.id), false);
    });

    test('a malformed id is a plain no, not a database error', async () => {
      const [a] = await friendPair();
      for (const bad of ['not-a-uuid', "'; DROP TABLE users; --", 'a'.repeat(5000), '\u0000', '123']) {
        assert.equal(await policy.canChat(a.id, bad), false);
      }
    });

    test('capital letters in an id make no difference', async () => {
      const [a, b] = await friendPair();
      assert.equal(await policy.canChat(a.id.toUpperCase(), b.id.toUpperCase()), true);
    });

    test('a disconnected friend may not, and may again after Undo', async () => {
      const [a, b] = await friendPair();
      await friends.disconnect(a.id, b.id);
      assert.equal(await policy.canChat(a.id, b.id), false);
      assert.equal(await policy.canChat(b.id, a.id), false);
      await friends.undoDisconnect(a.id, b.id);
      assert.equal(await policy.canChat(a.id, b.id), true);
    });

    test('a pending request is not a friendship', async () => {
      const [a, b] = await friendPair();
      await friends.disconnect(a.id, b.id);
      await friends.requestConnect(b.id, a.id);
      assert.equal(await policy.canChat(a.id, b.id), false);
    });

    test('a deleted account may not', async () => {
      const [a, b] = await friendPair();
      await new AuthService(ds.getRepository(User), new JwtService({ secret: 'test' })).deleteAccount(b.id);
      assert.equal(await policy.canChat(a.id, b.id), false);
    });
  });

  describe('getOrCreate', () => {
    test('creates one conversation with both members, pair stored low then high', async () => {
      const [a, b] = await friendPair();
      const ref = await conversations.getOrCreate(a.id, b.id);
      assert.equal(ref.created, true);
      assert.equal(ref.provider, 'stream');
      assert.equal(ref.providerChannelId, ref.id);
      const rows = await chatRows(a.id, b.id);
      assert.equal(rows.conversations.length, 1);
      assert.equal(rows.conversations[0].id, ref.id);
      assert.deepEqual(rows.members.map((m: any) => [m.user_id, m.desired_member, m.synced_member]), [
        [[a.id, b.id].sort()[0], true, false],
        [[a.id, b.id].sort()[1], true, false],
      ]);
    });

    test('asking again, from either side, returns the same conversation', async () => {
      const [a, b] = await friendPair();
      const first = await conversations.getOrCreate(a.id, b.id);
      const again = await conversations.getOrCreate(b.id, a.id);
      assert.equal(again.id, first.id);
      assert.equal(again.created, false);
      assert.equal((await chatRows(a.id, b.id)).conversations.length, 1);
    });

    for (let round = 1; round <= ROUNDS; round++) {
      test(`20 parallel creates give one conversation and one id (round ${round} of ${ROUNDS})`, async () => {
        const [a, b] = await friendPair();
        const results = await Promise.allSettled(
          Array.from({ length: 20 }, (_, i) => (i % 2 ? conversations.getOrCreate(a.id, b.id) : conversations.getOrCreate(b.id, a.id))),
        );
        assert.deepEqual(results.filter((r) => r.status === 'rejected'), []);
        const ids = new Set(results.map((r) => (r as PromiseFulfilledResult<{ id: string }>).value.id));
        assert.equal(ids.size, 1);
        const created = results.filter((r) => (r as PromiseFulfilledResult<{ created: boolean }>).value.created);
        assert.equal(created.length, 1);
        const rows = await chatRows(a.id, b.id);
        assert.equal(rows.conversations.length, 1);
        assert.equal(rows.members.length, 2);
      });
    }

    test('a stranger, yourself, an unknown user and a malformed id are all refused, and nothing is stored', async () => {
      const [a, b] = [await makeUser(), await makeUser()];
      await forbidden(conversations.getOrCreate(a.id, b.id));
      await forbidden(conversations.getOrCreate(a.id, a.id));
      await forbidden(conversations.getOrCreate(a.id, randomUUID()));
      await forbidden(conversations.getOrCreate(a.id, 'not-a-uuid'));
      const rows = await chatRows(a.id, b.id);
      assert.deepEqual([rows.conversations.length, rows.members.length], [0, 0]);
    });

    test('the refusal is the same whether the other user exists or not', async () => {
      const [a, b] = [await makeUser(), await makeUser()];
      const reason = async (peer: string) => {
        try { await conversations.getOrCreate(a.id, peer); } catch (e: any) { return e.message; }
        return 'allowed';
      };
      assert.equal(await reason(b.id), await reason(randomUUID()));
    });

    test('after a disconnect the conversation is refused, and it is the same one after Undo', async () => {
      const [a, b] = await friendPair();
      const first = await conversations.getOrCreate(a.id, b.id);
      await friends.disconnect(b.id, a.id);
      await forbidden(conversations.getOrCreate(a.id, b.id));
      await forbidden(conversations.getOrCreate(b.id, a.id));
      await friends.undoDisconnect(b.id, a.id);
      assert.equal((await conversations.getOrCreate(a.id, b.id)).id, first.id);
    });

    test('a deleted account takes its conversation with it, and the friend cannot reach it', async () => {
      const [a, b] = await friendPair();
      await conversations.getOrCreate(a.id, b.id);
      await new AuthService(ds.getRepository(User), new JwtService({ secret: 'test' })).deleteAccount(a.id);
      assert.equal((await chatRows(a.id, b.id)).conversations.length, 0);
      await forbidden(conversations.getOrCreate(b.id, a.id));
    });

    for (let round = 1; round <= ROUNDS; round++) {
      test(`disconnecting while a conversation is being created never leaves a half result (round ${round} of ${ROUNDS})`, async () => {
        const [a, b] = await friendPair();
        const creates = Array.from({ length: 10 }, () => conversations.getOrCreate(a.id, b.id));
        const disconnect = friends.disconnect(b.id, a.id);
        const results = await Promise.allSettled([...creates, disconnect]);
        const problems = results.flatMap((r) =>
          r.status === 'rejected' && !(r.reason instanceof ForbiddenException) ? [String(r.reason?.message ?? r.reason)] : [],
        );
        assert.deepEqual(problems, []);
        const rows = await chatRows(a.id, b.id);
        const succeeded = results.slice(0, 10).filter((r) => r.status === 'fulfilled').length;
        // either nobody got through (no rows) or the conversation is whole: one row, two members
        if (succeeded === 0) assert.deepEqual([rows.conversations.length, rows.members.length], [0, 0]);
        else assert.deepEqual([rows.conversations.length, rows.members.length], [1, 2]);
        await forbidden(conversations.getOrCreate(a.id, b.id));
      });
    }
  });
});
