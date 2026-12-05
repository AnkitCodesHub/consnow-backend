import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ConflictException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, MoreThan, QueryFailedError, Repository } from 'typeorm';
import { Connection, ConnectionStatus } from '../entities/connection.entity';
import { User } from '../entities/user.entity';
import {
  ConnectionRequest,
  ConnectionRequestStatus,
} from '../entities/connection-request.entity';
import { isConnected, pairLockKey, pairWhere } from './pair';

/** How long a Connect request stays open. */
export const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
/** After a decline, the sender must wait this long before asking again. */
export const DECLINE_COOLDOWN_MS = 3 * 60 * 60 * 1000;
/** Server-side Undo window (the app shows a 5 s snackbar; the extra covers slow networks). */
export const UNDO_WINDOW_MS = 15 * 1000;

/** What a friend row looks like from the caller's side. */
export type PeerState =
  | 'connected'
  | 'disconnected'
  | 'request_sent'
  | 'request_received'
  | 'cooldown';

export type ConnectionEventType =
  | 'connected'
  | 'disconnected'
  | 'request_sent'
  | 'request_received'
  | 'request_accepted'
  | 'request_declined'
  | 'request_cancelled';

/** Sent to ONE user (userId) about one friend (peerId). Used for WebSocket + push. */
export interface ConnectionEvent {
  userId: string;
  peerId: string;
  type: ConnectionEventType;
  peerName?: string;
  requestId?: string;
}

/** Repositories bound to the transaction that holds a pair's lock. */
interface PairTx {
  connections: Repository<Connection>;
  users: Repository<User>;
  requests: Repository<ConnectionRequest>;
  /** Sent only after the transaction has committed. */
  events: ConnectionEvent[];
}

const isUniqueViolation = (e: unknown) =>
  e instanceof QueryFailedError && (e.driverError as { code?: string })?.code === '23505';

@Injectable()
export class ConnectionsService {
  private readonly logger = new Logger(ConnectionsService.name);
  private readonly listeners: ((e: ConnectionEvent) => unknown)[] = [];

  constructor(
    @InjectRepository(Connection)
    private readonly connectionRepository: Repository<Connection>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(ConnectionRequest)
    private readonly requestRepository: Repository<ConnectionRequest>,
  ) {}

  /** WebSocket gateway and push service subscribe here (avoids a module cycle). */
  onEvent(listener: (e: ConnectionEvent) => unknown) {
    this.listeners.push(listener);
  }

  private emit(...events: ConnectionEvent[]) {
    for (const e of events) {
      for (const l of this.listeners) {
        Promise.resolve()
          .then(() => l(e))
          .catch((err) => this.logger.warn(`listener failed: ${err?.message ?? err}`));
      }
    }
  }

  // ── Per-pair locking ────────────────────────────────────────────────────

  /**
   * Runs `work` in a transaction holding a lock on this pair of users, so every change
   * to one friendship (connect, accept, disconnect, undo...) happens one at a time,
   * across all server instances. Re-read state inside; never nest two of these.
   * Use only the repositories passed in: a second pool connection could deadlock.
   */
  private async withPairLock<T>(a: string, b: string, work: (tx: PairTx) => Promise<T>): Promise<T> {
    const events: ConnectionEvent[] = [];
    const result = await this.connectionRepository.manager.transaction('READ COMMITTED', async (m) => {
      await m.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [pairLockKey(a, b)]);
      return work({
        connections: m.getRepository(Connection),
        users: m.getRepository(User),
        requests: m.getRepository(ConnectionRequest),
        events,
      });
    });
    this.emit(...events);
    return result;
  }

  // ── Connect by code (first time) ────────────────────────────────────────

  async createConnection(currentUserId: string, connectionCode: string) {
    const targetUser = await this.userRepository.findOne({
      where: { connectionCode: connectionCode.toUpperCase() },
    });

    if (!targetUser) {
      throw new NotFoundException('Invalid connection code');
    }

    if (targetUser.id === currentUserId) {
      throw new BadRequestException('Cannot connect to yourself');
    }

    const connect = () =>
      this.withPairLock(currentUserId, targetUser.id, (tx) => this.connectByCode(tx, currentUserId, targetUser.id));
    try {
      return await connect();
    } catch (e) {
      // Something that doesn't take the lock (e.g. an older server during a deploy)
      // inserted this pair first. The unique index stopped us; use its row.
      if (!isUniqueViolation(e)) throw e;
      return connect();
    }
  }

  private async connectByCode(tx: PairTx, currentUserId: string, targetId: string) {
    const rows = await this.findPairRows(tx, currentUserId, targetId);

    if (rows.length > 0) {
      if (isConnected(rows)) {
        // Idempotent: return existing active connection without error
        return this.formatConnection(rows[0], currentUserId);
      }
      if (rows.some((r) => r.status === ConnectionStatus.REVOKED)) {
        // They were connected and one side disconnected. Re-entering the code must NOT
        // silently reconnect (that would skip the other person's consent), so it sends
        // a normal Connect request instead. Mutual requests still connect instantly.
        const result = await this.connectRequest(tx, currentUserId, targetId);
        const [fresh] = await this.findPairRows(tx, currentUserId, targetId);
        return { ...this.formatConnection(fresh, currentUserId), ...result };
      }
      throw new ConflictException('Connection already exists');
    }

    await tx.connections.save(
      tx.connections.create({
        userAId: currentUserId,
        userBId: targetId,
        status: ConnectionStatus.ACTIVE,
      }),
    );
    // Reload with relations
    const [loaded] = await this.findPairRows(tx, currentUserId, targetId);
    const me = loaded.userAId === currentUserId ? loaded.userA : loaded.userB;
    tx.events.push({ userId: targetId, peerId: currentUserId, type: 'connected', peerName: me?.name });
    return this.formatConnection(loaded, currentUserId);
  }

  // ── Friends list ────────────────────────────────────────────────────────

  /**
   * includeDisconnected=false keeps the old response (active only) for app versions
   * that don't know about disconnected rows yet.
   */
  async getConnections(currentUserId: string, includeDisconnected = false) {
    const rows = await this.connectionRepository.find({
      where: [{ userAId: currentUserId }, { userBId: currentUserId }],
      relations: ['userA', 'userB'],
      order: { createdAt: 'ASC' },
    });
    // One entry per friend, judged by the same consent rule as hasActiveConnection().
    const byPeer = new Map<string, Connection[]>();
    for (const c of rows) {
      const peerId = c.userAId === currentUserId ? c.userBId : c.userAId;
      byPeer.set(peerId, [...(byPeer.get(peerId) ?? []), c]);
    }
    const connections = [...byPeer.values()].flatMap((pair) => {
      if (isConnected(pair)) return [pair[0]];
      const revoked = pair.find((c) => c.status === ConnectionStatus.REVOKED);
      return includeDisconnected && revoked ? [revoked] : [];
    });

    if (!includeDisconnected) {
      return connections.map((c) => this.formatConnection(c, currentUserId));
    }

    const now = new Date();
    const [pending, recentDeclines] = await Promise.all([
      this.requestRepository.find({
        where: [
          { fromUserId: currentUserId, status: ConnectionRequestStatus.PENDING, expiresAt: MoreThan(now) },
          { toUserId: currentUserId, status: ConnectionRequestStatus.PENDING, expiresAt: MoreThan(now) },
        ],
      }),
      this.requestRepository.find({
        where: {
          fromUserId: currentUserId,
          status: ConnectionRequestStatus.DECLINED,
          respondedAt: MoreThan(new Date(now.getTime() - DECLINE_COOLDOWN_MS)),
        },
      }),
    ]);

    return connections.map((c) => {
      const base = this.formatConnection(c, currentUserId);
      const peerId = base.peer.id;
      if (c.status === ConnectionStatus.ACTIVE) {
        return { ...base, state: 'connected' as PeerState };
      }
      const incoming = pending.find((r) => r.fromUserId === peerId && r.toUserId === currentUserId);
      const outgoing = pending.find((r) => r.fromUserId === currentUserId && r.toUserId === peerId);
      const declined = recentDeclines
        .filter((r) => r.toUserId === peerId && r.respondedAt)
        .sort((a, b) => b.respondedAt!.getTime() - a.respondedAt!.getTime())[0];

      let state: PeerState = 'disconnected';
      let request: ConnectionRequest | undefined;
      let cooldownUntil: string | null = null;
      if (incoming) {
        state = 'request_received';
        request = incoming;
      } else if (outgoing) {
        state = 'request_sent';
        request = outgoing;
      } else if (declined) {
        state = 'cooldown';
        cooldownUntil = new Date(declined.respondedAt!.getTime() + DECLINE_COOLDOWN_MS).toISOString();
      }
      return {
        ...base,
        state,
        requestId: request?.id ?? null,
        requestExpiresAt: request?.expiresAt?.toISOString() ?? null,
        cooldownUntil,
        disconnectedByMe: c.disconnectedBy === currentUserId,
      };
    });
  }

  // ── Disconnect + Undo ───────────────────────────────────────────────────

  async disconnect(currentUserId: string, peerId: string) {
    return this.withPairLock(currentUserId, peerId, async (tx) => {
      const rows = await this.requirePairRows(tx, currentUserId, peerId);
      if (rows.every((r) => r.status === ConnectionStatus.REVOKED)) {
        // Already disconnected. If the OTHER side now disconnects too, the first
        // person's Undo must not be able to bring the friendship back.
        if (rows.some((r) => r.disconnectedBy && r.disconnectedBy !== currentUserId)) {
          await this.voidUndo(tx, rows);
        }
        return { state: 'disconnected' as PeerState, undoUntil: null };
      }
      // Only a fully connected pair can be undone back to connected.
      const undoable = isConnected(rows);
      const now = new Date();
      for (const r of rows) {
        r.status = ConnectionStatus.REVOKED;
        r.disconnectedBy = undoable ? currentUserId : null;
        r.disconnectedAt = now;
      }
      await tx.connections.save(rows);
      await this.closePendingBetween(tx, currentUserId, peerId, ConnectionRequestStatus.CANCELLED);

      // Silent for the other person (no push), but both screens update live.
      tx.events.push(
        { userId: peerId, peerId: currentUserId, type: 'disconnected' },
        { userId: currentUserId, peerId, type: 'disconnected' },
      );
      return {
        state: 'disconnected' as PeerState,
        undoUntil: undoable ? new Date(now.getTime() + UNDO_WINDOW_MS).toISOString() : null,
      };
    });
  }

  async undoDisconnect(currentUserId: string, peerId: string) {
    return this.withPairLock(currentUserId, peerId, async (tx) => {
      const rows = await this.requirePairRows(tx, currentUserId, peerId);
      if (isConnected(rows)) return { state: 'connected' as PeerState };
      const withinWindow = rows.every(
        (r) =>
          r.status === ConnectionStatus.REVOKED &&
          r.disconnectedBy === currentUserId &&
          r.disconnectedAt != null &&
          Date.now() - r.disconnectedAt.getTime() <= UNDO_WINDOW_MS,
      );
      if (!withinWindow) {
        throw new ConflictException('Undo is no longer available. Send a Connect request instead.');
      }
      await this.activate(tx, rows);
      await this.closePendingBetween(tx, currentUserId, peerId, ConnectionRequestStatus.CANCELLED);
      tx.events.push(
        { userId: peerId, peerId: currentUserId, type: 'connected' },
        { userId: currentUserId, peerId, type: 'connected' },
      );
      return { state: 'connected' as PeerState };
    });
  }

  // ── Requests ────────────────────────────────────────────────────────────

  /** Tap "Connect" on a disconnected friend. */
  async requestConnect(currentUserId: string, peerId: string) {
    if (currentUserId === peerId) throw new BadRequestException('Cannot connect to yourself');
    return this.withPairLock(currentUserId, peerId, (tx) => this.connectRequest(tx, currentUserId, peerId));
  }

  private async connectRequest(tx: PairTx, currentUserId: string, peerId: string) {
    const rows = await this.findPairRows(tx, currentUserId, peerId);
    if (rows.length === 0) {
      throw new NotFoundException('You were never connected with this user. Use their code instead.');
    }
    if (isConnected(rows)) return { state: 'connected' as PeerState };

    const now = new Date();

    // Both tapped Connect: that is mutual consent, connect right away.
    const incoming = await tx.requests.findOne({
      where: {
        fromUserId: peerId,
        toUserId: currentUserId,
        status: ConnectionRequestStatus.PENDING,
        expiresAt: MoreThan(now),
      },
    });
    if (incoming) {
      await this.accept(tx, currentUserId, incoming);
      return { state: 'connected' as PeerState };
    }

    const outgoing = await tx.requests.findOne({
      where: {
        fromUserId: currentUserId,
        toUserId: peerId,
        status: ConnectionRequestStatus.PENDING,
        expiresAt: MoreThan(now),
      },
    });
    if (outgoing) {
      return {
        state: 'request_sent' as PeerState,
        requestId: outgoing.id,
        requestExpiresAt: outgoing.expiresAt.toISOString(),
      };
    }

    const declined = await tx.requests.findOne({
      where: {
        fromUserId: currentUserId,
        toUserId: peerId,
        status: ConnectionRequestStatus.DECLINED,
        respondedAt: MoreThan(new Date(now.getTime() - DECLINE_COOLDOWN_MS)),
      },
      order: { respondedAt: 'DESC' },
    });
    if (declined?.respondedAt) {
      const cooldownUntil = new Date(declined.respondedAt.getTime() + DECLINE_COOLDOWN_MS);
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Request was declined. You can ask again later.',
          cooldownUntil: cooldownUntil.toISOString(),
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const request = await tx.requests.save(
      tx.requests.create({
        fromUserId: currentUserId,
        toUserId: peerId,
        status: ConnectionRequestStatus.PENDING,
        expiresAt: new Date(now.getTime() + REQUEST_TTL_MS),
      }),
    );
    const me = await tx.users.findOne({ where: { id: currentUserId } });
    tx.events.push(
      { userId: peerId, peerId: currentUserId, type: 'request_received', requestId: request.id, peerName: me?.name },
      { userId: currentUserId, peerId, type: 'request_sent', requestId: request.id },
    );
    return {
      state: 'request_sent' as PeerState,
      requestId: request.id,
      requestExpiresAt: request.expiresAt.toISOString(),
    };
  }

  /** Requests waiting for MY answer (the inbox). Expired ones are left out. */
  async listIncomingRequests(currentUserId: string) {
    const requests = await this.requestRepository.find({
      where: {
        toUserId: currentUserId,
        status: ConnectionRequestStatus.PENDING,
        expiresAt: MoreThan(new Date()),
      },
      order: { createdAt: 'DESC' },
    });
    if (requests.length === 0) return [];
    const users = await this.userRepository.find({
      where: { id: In(requests.map((r) => r.fromUserId)) },
    });
    const names = new Map(users.map((u) => [u.id, u.name]));
    return requests.map((r) => ({
      id: r.id,
      from: { id: r.fromUserId, name: names.get(r.fromUserId) ?? '' },
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
    }));
  }

  async acceptRequest(currentUserId: string, requestId: string) {
    const where = { id: requestId, toUserId: currentUserId };
    // Read once to learn the pair, then again under its lock.
    const found = await this.requestRepository.findOne({ where });
    if (!found) throw new NotFoundException('Request not found');
    return this.withPairLock(currentUserId, found.fromUserId, async (tx) => {
      const request = await tx.requests.findOne({ where });
      if (!request) throw new NotFoundException('Request not found');
      // A repeat of an accept that already went through (double tap, both sides at once)
      // succeeds quietly for as long as the two are still connected.
      const alreadyDone =
        request.status === ConnectionRequestStatus.ACCEPTED &&
        isConnected(await this.findPairRows(tx, currentUserId, request.fromUserId));
      if (!alreadyDone) {
        if (request.status !== ConnectionRequestStatus.PENDING || request.expiresAt.getTime() <= Date.now()) {
          throw new HttpException('This request has expired or was already answered', HttpStatus.GONE);
        }
        await this.accept(tx, currentUserId, request);
      }
      const [fresh] = await this.findPairRows(tx, currentUserId, request.fromUserId);
      return { ...this.formatConnection(fresh, currentUserId), state: 'connected' as PeerState };
    });
  }

  /** Applies a pending, unexpired request addressed to me. Caller holds the pair lock. */
  private async accept(tx: PairTx, currentUserId: string, request: ConnectionRequest) {
    const rows = await this.requirePairRows(tx, currentUserId, request.fromUserId);
    await this.activate(tx, rows);
    request.status = ConnectionRequestStatus.ACCEPTED;
    request.respondedAt = new Date();
    await tx.requests.save(request);
    // An opposite request (I had also asked) is now settled too
    await this.closePendingBetween(tx, currentUserId, request.fromUserId, ConnectionRequestStatus.ACCEPTED);

    const me = await tx.users.findOne({ where: { id: currentUserId } });
    tx.events.push(
      { userId: request.fromUserId, peerId: currentUserId, type: 'request_accepted', peerName: me?.name, requestId: request.id },
      { userId: currentUserId, peerId: request.fromUserId, type: 'connected', requestId: request.id },
    );
  }

  async declineRequest(currentUserId: string, requestId: string) {
    const where = { id: requestId, toUserId: currentUserId };
    const found = await this.requestRepository.findOne({ where });
    if (!found) throw new NotFoundException('Request not found');
    return this.withPairLock(currentUserId, found.fromUserId, async (tx) => {
      const request = await tx.requests.findOne({ where });
      if (!request || request.status !== ConnectionRequestStatus.PENDING) return { success: true };
      request.status = ConnectionRequestStatus.DECLINED;
      request.respondedAt = new Date();
      await tx.requests.save(request);
      // If the person who disconnected asked again and I said no, their Undo is over.
      const rows = await this.findPairRows(tx, currentUserId, request.fromUserId);
      if (rows.some((r) => r.disconnectedBy === request.fromUserId)) await this.voidUndo(tx, rows);
      tx.events.push(
        { userId: request.fromUserId, peerId: currentUserId, type: 'request_declined', requestId },
        { userId: currentUserId, peerId: request.fromUserId, type: 'request_declined', requestId },
      );
      return { success: true };
    });
  }

  async cancelRequest(currentUserId: string, requestId: string) {
    const where = { id: requestId, fromUserId: currentUserId };
    const found = await this.requestRepository.findOne({ where });
    if (!found) throw new NotFoundException('Request not found');
    return this.withPairLock(currentUserId, found.toUserId, async (tx) => {
      const request = await tx.requests.findOne({ where });
      if (!request || request.status !== ConnectionRequestStatus.PENDING) return { success: true };
      request.status = ConnectionRequestStatus.CANCELLED;
      request.respondedAt = new Date();
      await tx.requests.save(request);
      tx.events.push(
        { userId: request.toUserId, peerId: currentUserId, type: 'request_cancelled', requestId },
        { userId: currentUserId, peerId: request.toUserId, type: 'request_cancelled', requestId },
      );
      return { success: true };
    });
  }

  // ── Consent check used by steps / activity / profile views ──────────────

  async hasActiveConnection(userIdA: string, userIdB: string): Promise<boolean> {
    if (!userIdA || !userIdB || userIdA === userIdB) return false;
    const rows = await this.connectionRepository.find({
      where: pairWhere(userIdA, userIdB),
      select: { id: true, status: true },
      loadEagerRelations: false,
    });
    return isConnected(rows);
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  /** The pair's friendship, oldest first. The unique index means at most one row. */
  private findPairRows(tx: PairTx, a: string, b: string) {
    return tx.connections.find({
      where: pairWhere(a, b),
      relations: ['userA', 'userB'],
      order: { createdAt: 'ASC' },
    });
  }

  private async requirePairRows(tx: PairTx, a: string, b: string) {
    const rows = await this.findPairRows(tx, a, b);
    if (rows.length === 0) throw new NotFoundException('Connection not found');
    return rows;
  }

  private async activate(tx: PairTx, rows: Connection[]) {
    for (const r of rows) {
      r.status = ConnectionStatus.ACTIVE;
      r.disconnectedBy = null;
      r.disconnectedAt = null;
    }
    await tx.connections.save(rows);
  }

  /** Nobody may Undo any more; reconnecting now needs a Connect request. */
  private async voidUndo(tx: PairTx, rows: Connection[]) {
    for (const r of rows) r.disconnectedBy = null;
    await tx.connections.save(rows);
  }

  /** Close every still-pending request between two users (either direction). */
  private async closePendingBetween(tx: PairTx, a: string, b: string, status: ConnectionRequestStatus) {
    const open = await tx.requests.find({
      where: [
        { fromUserId: a, toUserId: b, status: ConnectionRequestStatus.PENDING },
        { fromUserId: b, toUserId: a, status: ConnectionRequestStatus.PENDING },
      ],
    });
    if (open.length === 0) return;
    const now = new Date();
    for (const r of open) {
      r.status = status;
      r.respondedAt = now;
    }
    await tx.requests.save(open);
  }

  private formatConnection(connection: Connection, currentUserId: string) {
    const peer =
      connection.userAId === currentUserId
        ? connection.userB
        : connection.userA;
    return {
      id: connection.id,
      status: connection.status,
      peer: {
        id: peer.id,
        name: peer.name,
        sharingEnabled: peer.sharingEnabled,
      },
      createdAt: connection.createdAt,
    };
  }
}
