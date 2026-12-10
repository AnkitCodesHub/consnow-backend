import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The six chat tables (messaging step B2, docs/12_MESSAGING_TABLES.md). Only adds tables:
 * no existing table is touched. They are created even while MESSAGING_ENABLED is off.
 * Deleting a user removes their chat rows through the foreign keys.
 */
export class ChatTables1765000000000 implements MigrationInterface {
  name = 'ChatTables1765000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE "chat_provider_users" (
        "user_id" uuid NOT NULL,
        "provider" varchar(20) NOT NULL,
        "provider_user_id" varchar(64) NOT NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "pk_chat_provider_users" PRIMARY KEY ("user_id", "provider"),
        CONSTRAINT "uq_chat_provider_users_provider_id" UNIQUE ("provider", "provider_user_id"),
        CONSTRAINT "fk_chat_provider_users_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE CASCADE
      )`);

    await q.query(`
      CREATE TABLE "chat_conversations" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "user_low_id" uuid NOT NULL,
        "user_high_id" uuid NOT NULL,
        "provider" varchar(20) NOT NULL,
        "provider_channel_id" varchar(64) NOT NULL,
        "provider_created_at" timestamptz,
        "last_message_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "pk_chat_conversations" PRIMARY KEY ("id"),
        CONSTRAINT "chk_chat_conversations_pair" CHECK ("user_low_id" < "user_high_id"),
        CONSTRAINT "uq_chat_conversations_pair" UNIQUE ("user_low_id", "user_high_id"),
        CONSTRAINT "uq_chat_conversations_channel" UNIQUE ("provider", "provider_channel_id"),
        CONSTRAINT "fk_chat_conversations_low" FOREIGN KEY ("user_low_id")
          REFERENCES "users" ("id") ON DELETE CASCADE,
        CONSTRAINT "fk_chat_conversations_high" FOREIGN KEY ("user_high_id")
          REFERENCES "users" ("id") ON DELETE CASCADE
      )`);
    await q.query(`CREATE INDEX "idx_chat_conversations_high" ON "chat_conversations" ("user_high_id")`);

    await q.query(`
      CREATE TABLE "chat_conversation_members" (
        "conversation_id" uuid NOT NULL,
        "user_id" uuid NOT NULL,
        "desired_member" boolean NOT NULL,
        "synced_member" boolean NOT NULL DEFAULT false,
        "sync_attempts" integer NOT NULL DEFAULT 0,
        "last_sync_error" text,
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "pk_chat_members" PRIMARY KEY ("conversation_id", "user_id"),
        CONSTRAINT "fk_chat_members_conversation" FOREIGN KEY ("conversation_id")
          REFERENCES "chat_conversations" ("id") ON DELETE CASCADE,
        CONSTRAINT "fk_chat_members_user" FOREIGN KEY ("user_id")
          REFERENCES "users" ("id") ON DELETE CASCADE
      )`);
    await q.query(`
      CREATE INDEX "idx_chat_members_unsynced" ON "chat_conversation_members" ("conversation_id")
        WHERE "desired_member" <> "synced_member"`);

    await q.query(`
      CREATE TABLE "chat_messages" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "conversation_id" uuid NOT NULL,
        "sender_id" uuid NOT NULL,
        "provider_message_id" varchar(128) NOT NULL,
        "text" text,
        "created_at" timestamptz NOT NULL,
        "updated_at" timestamptz NOT NULL,
        "deleted_at" timestamptz,
        CONSTRAINT "pk_chat_messages" PRIMARY KEY ("id"),
        CONSTRAINT "uq_chat_messages_provider_id" UNIQUE ("provider_message_id"),
        CONSTRAINT "fk_chat_messages_member" FOREIGN KEY ("conversation_id", "sender_id")
          REFERENCES "chat_conversation_members" ("conversation_id", "user_id") ON DELETE CASCADE
      )`);
    await q.query(`
      CREATE INDEX "idx_chat_messages_conversation" ON "chat_messages" ("conversation_id", "created_at")`);

    await q.query(`
      CREATE TABLE "chat_read_state" (
        "conversation_id" uuid NOT NULL,
        "user_id" uuid NOT NULL,
        "last_read_message_id" varchar(128),
        "last_read_at" timestamptz,
        CONSTRAINT "pk_chat_read_state" PRIMARY KEY ("conversation_id", "user_id"),
        CONSTRAINT "fk_chat_read_state_member" FOREIGN KEY ("conversation_id", "user_id")
          REFERENCES "chat_conversation_members" ("conversation_id", "user_id") ON DELETE CASCADE
      )`);

    await q.query(`
      CREATE TABLE "chat_webhook_inbox" (
        "id" BIGSERIAL NOT NULL,
        "provider" varchar(20) NOT NULL,
        "event_id" varchar(128) NOT NULL,
        "event_type" varchar(64) NOT NULL,
        "payload" text NOT NULL,
        "status" varchar(16) NOT NULL DEFAULT 'pending',
        "attempts" integer NOT NULL DEFAULT 0,
        "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
        "last_error" text,
        "received_at" timestamptz NOT NULL DEFAULT now(),
        "processed_at" timestamptz,
        CONSTRAINT "pk_chat_webhook_inbox" PRIMARY KEY ("id"),
        CONSTRAINT "uq_chat_webhook_inbox_event" UNIQUE ("provider", "event_id"),
        CONSTRAINT "chk_chat_webhook_inbox_status" CHECK ("status" IN ('pending', 'done', 'dead'))
      )`);
    await q.query(`
      CREATE INDEX "idx_chat_webhook_inbox_pending" ON "chat_webhook_inbox" ("next_attempt_at")
        WHERE "status" = 'pending'`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // children first
    for (const table of [
      'chat_webhook_inbox',
      'chat_read_state',
      'chat_messages',
      'chat_conversation_members',
      'chat_conversations',
      'chat_provider_users',
    ]) {
      await q.query(`DROP TABLE "${table}"`);
    }
  }
}
