import { Connection, ConnectionStatus } from '../entities/connection.entity';

/**
 * A friendship belongs to an unordered pair of users: A->B and B->A are the same one.
 * The database enforces one row per pair (uq_connections_unordered_pair).
 */

/** TypeORM `where` matching the pair's friendship, whichever side created it. */
export const pairWhere = (a: string, b: string) => [
  { userAId: a, userBId: b },
  { userAId: b, userBId: a },
];

/** Same key for (a, b) and (b, a). Used for the per-pair database lock. */
export const pairLockKey = (a: string, b: string) =>
  `friendship:${[a.toLowerCase(), b.toLowerCase()].sort().join(':')}`;

/**
 * The consent rule. Fails closed: no row, an unknown status, or rows that disagree
 * (only possible in data older than the unique index) all mean "not connected".
 */
export const isConnected = (rows: Pick<Connection, 'status'>[]) =>
  rows.length > 0 && rows.every((r) => r.status === ConnectionStatus.ACTIVE);
