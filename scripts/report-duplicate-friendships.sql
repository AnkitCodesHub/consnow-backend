-- CONSNow friendship integrity report. READ ONLY: it changes nothing.
-- Run before deploying migration 1764000000000-UniqueFriendshipPair:
--   psql "<database url>" -f scripts/report-duplicate-friendships.sql
-- Output contains internal IDs, statuses and timestamps only (no names or emails).

BEGIN TRANSACTION READ ONLY;

-- 1. Summary. The migration needs duplicate_pairs = 0.
SELECT
  (SELECT count(*) FROM connections) AS connection_rows,
  (SELECT count(*) FROM (
     SELECT 1 FROM connections
      GROUP BY LEAST(user_a_id, user_b_id), GREATEST(user_a_id, user_b_id)
     HAVING count(*) > 1) d) AS duplicate_pairs,
  (SELECT count(*) FROM connections WHERE user_a_id = user_b_id) AS self_connections,
  (SELECT count(*) FROM connections WHERE status IS NULL) AS rows_without_status;

-- 2. Every row that belongs to a duplicated pair, with its status.
WITH dup AS (
  SELECT LEAST(user_a_id, user_b_id) AS low_id, GREATEST(user_a_id, user_b_id) AS high_id
    FROM connections
   GROUP BY 1, 2
  HAVING count(*) > 1
)
SELECT d.low_id AS user_low_id, d.high_id AS user_high_id,
       c.id AS connection_id, c.user_a_id, c.user_b_id, c.status,
       c.created_at, c.disconnected_by, c.disconnected_at
  FROM dup d
  JOIN connections c
    ON LEAST(c.user_a_id, c.user_b_id) = d.low_id
   AND GREATEST(c.user_a_id, c.user_b_id) = d.high_id
 ORDER BY d.low_id, d.high_id, c.created_at;

-- 3. Rows where a user is connected to themselves (does not block the migration).
SELECT id AS connection_id, user_a_id, status, created_at
  FROM connections
 WHERE user_a_id = user_b_id;

-- 4. Pairs with more than one open Connect request (does not block the migration).
SELECT LEAST(from_user_id, to_user_id) AS user_low_id,
       GREATEST(from_user_id, to_user_id) AS user_high_id,
       count(*) AS open_requests,
       array_agg(id ORDER BY created_at) AS request_ids
  FROM connection_requests
 WHERE status = 'pending' AND expires_at > now()
 GROUP BY 1, 2
HAVING count(*) > 1;

ROLLBACK;
