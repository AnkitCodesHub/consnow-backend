import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * At most one friendship per unordered pair of users (A->B and B->A are the same pair).
 *
 * An expression index, so no column is added and no row is touched. If duplicates
 * already exist this migration stops without changing anything: which row to keep is
 * a human decision. List them with scripts/report-duplicate-friendships.sql.
 */
export class UniqueFriendshipPair1764000000000 implements MigrationInterface {
  name = 'UniqueFriendshipPair1764000000000';

  public async up(q: QueryRunner): Promise<void> {
    const [{ count }] = await q.query(`
      SELECT count(*)::int AS count FROM (
        SELECT 1 FROM "connections"
         GROUP BY LEAST("user_a_id", "user_b_id"), GREATEST("user_a_id", "user_b_id")
        HAVING count(*) > 1
      ) duplicates`);
    if (count > 0) {
      throw new Error(
        `Cannot add uq_connections_unordered_pair: ${count} duplicated friendship pair(s) exist. ` +
          'Nothing was changed. Run scripts/report-duplicate-friendships.sql and decide on the cleanup first.',
      );
    }
    await q.query(`
      CREATE UNIQUE INDEX "uq_connections_unordered_pair"
        ON "connections" (LEAST("user_a_id", "user_b_id"), GREATEST("user_a_id", "user_b_id"))`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "uq_connections_unordered_pair"`);
  }
}
