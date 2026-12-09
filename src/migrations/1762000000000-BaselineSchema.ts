import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Baseline of the four tables that the old `synchronize` created before migrations existed
 * (POSTMORTEM #4 and #6): users, connections, daily_steps, last_unlock.
 *
 * Its timestamp sorts BEFORE every other migration, so an empty database can boot from
 * migrations alone. Every statement is idempotent: on production, where these tables already
 * exist, it changes nothing.
 *
 * Columns that later migrations add are NOT repeated here (connections.disconnected_by/at,
 * users.fcm_token, apns_token, apns_env, last_wake_push_at), so those migrations still run
 * for real on a fresh database. Constraint and index names are the ones TypeORM generated in
 * production.
 *
 * down() does nothing on purpose: reverting must never drop tables that hold user data.
 */
export class BaselineSchema1762000000000 implements MigrationInterface {
  name = 'BaselineSchema1762000000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp"`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS "users" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "name" character varying(100) NOT NULL,
        "email" character varying(255) NOT NULL,
        "password_hash" character varying(255) NOT NULL,
        "connection_code" character varying(8) NOT NULL,
        "sharing_enabled" boolean NOT NULL DEFAULT true,
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_a3ffb1c0c8416b9fc6f907b7433" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_97672ac88f789774dd47f7c8be3" UNIQUE ("email"),
        CONSTRAINT "UQ_642a9f8dce6dc12b28e547295fb" UNIQUE ("connection_code")
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_97672ac88f789774dd47f7c8be" ON "users" ("email")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_642a9f8dce6dc12b28e547295f" ON "users" ("connection_code")`);

    await q.query(`
      DO $$ BEGIN
        CREATE TYPE "public"."connections_status_enum" AS ENUM('pending', 'active', 'revoked');
      EXCEPTION WHEN duplicate_object THEN NULL;
      END $$`);
    await q.query(`
      CREATE TABLE IF NOT EXISTS "connections" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "user_a_id" uuid NOT NULL,
        "user_b_id" uuid NOT NULL,
        "status" "public"."connections_status_enum" NOT NULL DEFAULT 'active',
        "created_at" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_0a1f844af3122354cbd487a8d03" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_b809e185a41c94b833427a6e236" UNIQUE ("user_a_id", "user_b_id"),
        CONSTRAINT "FK_d5e2764cf7946f52be8ca174c13" FOREIGN KEY ("user_a_id") REFERENCES "users"("id"),
        CONSTRAINT "FK_6231a53b5008c78392ef711a6ec" FOREIGN KEY ("user_b_id") REFERENCES "users"("id")
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_d5e2764cf7946f52be8ca174c1" ON "connections" ("user_a_id")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_6231a53b5008c78392ef711a6e" ON "connections" ("user_b_id")`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS "daily_steps" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "user_id" uuid NOT NULL,
        "date" date NOT NULL,
        "step_count" integer NOT NULL DEFAULT 0,
        "updated_at" TIMESTAMP NOT NULL DEFAULT now(),
        "is_active" boolean NOT NULL DEFAULT false,
        "last_active_at" TIMESTAMP,
        CONSTRAINT "PK_d5850d0334fff19b91762b9daf8" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_fb34a088178ecb4bbc6caea7ecc" UNIQUE ("user_id", "date"),
        CONSTRAINT "FK_15afba5b6c677e02ca3b7513eac" FOREIGN KEY ("user_id") REFERENCES "users"("id")
      )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_15afba5b6c677e02ca3b7513ea" ON "daily_steps" ("user_id")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_3a5a95733eea6c0377a518ebd4" ON "daily_steps" ("date")`);

    await q.query(`
      CREATE TABLE IF NOT EXISTS "last_unlock" (
        "userId" character varying NOT NULL,
        "unlockedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "isLocked" boolean NOT NULL DEFAULT true,
        "lastHeartbeatAt" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "PK_226914ad82fcd2b60bab2ec84cd" PRIMARY KEY ("userId")
      )`);
  }

  public async down(): Promise<void> {
    // Intentionally empty: never drop users, connections, daily_steps or last_unlock.
  }
}
