// keeps each chat channel's members in step with the friendship (disconnect removes, undo adds back)

import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConnectionEvent, ConnectionsService } from '../connections/connections.service';
import { ChatPolicyService } from './chat-policy.service';
import { ChatConversation } from './entities/chat-conversation.entity';
import { CHAT_SYSTEM_USER_ID, MESSAGING_PROVIDER, MessagingProvider, ProviderError } from './provider/messaging-provider';
import { normalizeUserId } from './user-id';

export const MEMBERSHIP_SYNC_OPTIONS = Symbol('MEMBERSHIP_SYNC_OPTIONS');

export interface MembershipSyncOptions {
  /** How often the repair sweep runs. 0 = never (tests). */
  sweepIntervalMs: number;
  /** Wait before retrying a failed sync (doubles each time, up to MAX_QUICK_RETRIES). 0 = no quick retry. */
  retryDelayMs: number;
  /** Run one sweep when the server starts. */
  sweepOnStart: boolean;
}

export const DEFAULT_MEMBERSHIP_SYNC_OPTIONS: MembershipSyncOptions = {
  sweepIntervalMs: 5 * 60_000,
  retryDelayMs: 15_000,
  sweepOnStart: true,
};

/** Quick retries per failed conversation; after that the 5 minute sweep keeps trying. */
const MAX_QUICK_RETRIES = 5;
const SWEEP_PAGE = 200;
const USER_RECONCILE_LIMIT = 100;

export interface SyncResult {
  /** none: no such conversation. ok: now agrees (or already did). failed: the chat service failed, will be retried. */
  status: 'none' | 'ok' | 'failed';
}

/** Events that can change who is a friend. */
const FRIENDSHIP_EVENTS = new Set(['connected', 'disconnected', 'request_accepted']);

/**
 * The friendship decides who belongs in a channel ("desired"); the chat service is told to match
 * ("synced"). A disconnect removes both people, an undo or a new connect adds them back with
 * their history (decision D1).
 *
 * Three things trigger a sync, so one lost event never leaves a stale channel for long:
 *  1. the friendship events of ConnectionsService (instant),
 *  2. a quick retry after a failure, then the repair sweep every few minutes and at startup,
 *  3. a per-user check whenever that user asks for a chat token.
 *
 * Syncs of one conversation run one at a time (a database lock), and each starts by reading the
 * friendship again. So however disconnects, undos and syncs overlap, the last one to run leaves
 * the channel matching the friendship at that moment.
 */
@Injectable()
export class MembershipSyncService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MembershipSyncService.name);
  private readonly options: MembershipSyncOptions;
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly timers = new Set<NodeJS.Timeout>();
  /** Pairs with a sync already waiting to start, so the two events of one change cause one sync. */
  private readonly waiting = new Set<string>();
  private sweeping = false;
  private stopped = false;

  constructor(
    @InjectRepository(ChatConversation) private readonly conversations: Repository<ChatConversation>,
    private readonly policy: ChatPolicyService,
    @Inject(MESSAGING_PROVIDER) private readonly provider: MessagingProvider,
    private readonly connections: ConnectionsService,
    @Optional() @Inject(MEMBERSHIP_SYNC_OPTIONS) options?: MembershipSyncOptions,
  ) {
    this.options = options ?? DEFAULT_MEMBERSHIP_SYNC_OPTIONS;
  }

  onApplicationBootstrap(): void {
    this.connections.onEvent((event: ConnectionEvent) => {
      if (FRIENDSHIP_EVENTS.has(event.type)) this.syncSoon(event.userId, event.peerId);
    });
    if (this.options.sweepOnStart) void this.sweep(); // in the background: never delays the boot
    if (this.options.sweepIntervalMs > 0) {
      const timer = setInterval(() => void this.sweep(), this.options.sweepIntervalMs);
      timer.unref();
      this.timers.add(timer);
    }
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.timers.forEach((t) => clearTimeout(t));
    this.timers.clear();
  }

  /** Resolves when every sync that has started has finished. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  /**
   * For friendship events. Every change arrives as two events (one per person), so the sync
   * starts a moment later and both share it. It reads the friendship when it runs, so an event
   * that arrives while it waits is covered too.
   */
  private syncSoon(a: string, b: string): void {
    const key = [a, b].map((id) => id.toLowerCase()).sort().join(':');
    if (this.waiting.has(key)) return;
    this.waiting.add(key);
    const run = new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      this.waiting.delete(key);
      return this.syncPairNow(a, b);
    });
    this.track(run).catch((error) => this.logger.warn(`membership sync failed: ${error instanceof Error ? error.message : 'unknown error'}`));
  }

  /** Bring the channel of this pair (if they have one) in line with their friendship. */
  syncPair(a: string, b: string): Promise<SyncResult> {
    return this.track(this.syncPairNow(a, b));
  }

  /** Check every conversation of one user. Called when they ask for a chat token. */
  reconcileUser(userId: string): Promise<void> {
    return this.track(this.reconcileUserNow(userId));
  }

  /** Check every conversation. Runs at startup and every few minutes. */
  sweep(): Promise<void> {
    return this.track(this.sweepNow());
  }

  // ── Work ────────────────────────────────────────────────────────────────

  private track<T>(work: Promise<T>): Promise<T> {
    this.inflight.add(work);
    const done = () => this.inflight.delete(work);
    work.then(done, done);
    return work;
  }

  private async syncPairNow(a: string, b: string): Promise<SyncResult> {
    const x = normalizeUserId(a);
    const y = normalizeUserId(b);
    if (!x || !y || x === y) return { status: 'none' };
    const [low, high] = x < y ? [x, y] : [y, x];
    const conversation = await this.conversations.findOne({ where: { userLowId: low, userHighId: high } });
    return conversation ? this.syncConversation(conversation, 0) : { status: 'none' };
  }

  private async reconcileUserNow(userId: string): Promise<void> {
    const id = normalizeUserId(userId);
    if (!id) return;
    const mine = await this.conversations.find({
      where: [{ userLowId: id }, { userHighId: id }],
      order: { createdAt: 'ASC' },
      take: USER_RECONCILE_LIMIT,
    });
    for (const conversation of mine) await this.syncConversationSafely(conversation);
  }

  private async sweepNow(): Promise<void> {
    if (this.sweeping || this.stopped) return; // a slow sweep is not started twice
    this.sweeping = true;
    try {
      let after: string | undefined;
      for (;;) {
        const page = await this.conversations
          .createQueryBuilder('c')
          .where(after ? 'c.id > :after' : '1=1', { after })
          .orderBy('c.id', 'ASC')
          .take(SWEEP_PAGE)
          .getMany();
        if (page.length === 0) break;
        for (const conversation of page) await this.syncConversationSafely(conversation);
        after = page[page.length - 1].id;
      }
    } catch (error) {
      this.logger.warn(`membership sweep stopped: ${error instanceof Error ? error.message : 'unknown error'}`);
    } finally {
      this.sweeping = false;
    }
  }

  /** One conversation failing (for any reason) must not stop the others. */
  private async syncConversationSafely(conversation: ChatConversation): Promise<void> {
    try {
      await this.syncConversation(conversation, 0);
    } catch (error) {
      this.logger.warn(`membership sync failed for one conversation: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  /**
   * The core. Under a lock for this conversation: read the friendship, record it as "desired",
   * and if the chat service disagrees tell it what to do, then record that it now agrees.
   */
  private async syncConversation(conversation: ChatConversation, attempt: number): Promise<SyncResult> {
    const result = await this.conversations.manager.transaction('READ COMMITTED', async (tx): Promise<SyncResult> => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`chat-sync:${conversation.id}`]);
      const desired = await this.policy.canChat(conversation.userLowId, conversation.userHighId, tx);

      await tx.query(
        `UPDATE chat_conversation_members SET desired_member = $2 WHERE conversation_id = $1::uuid AND desired_member <> $2`,
        [conversation.id, desired],
      );
      const pending: { user_id: string }[] = await tx.query(
        `SELECT user_id FROM chat_conversation_members WHERE conversation_id = $1::uuid AND synced_member <> $2`,
        [conversation.id, desired],
      );
      if (pending.length === 0) return { status: 'ok' };

      const [{ created }] = await tx.query(
        `SELECT provider_created_at IS NOT NULL AS created FROM chat_conversations WHERE id = $1::uuid`,
        [conversation.id],
      );
      // The chat service has no channel yet: nothing to remove, and opening the conversation will add.
      if (!created) {
        if (!desired) await this.markSynced(tx, conversation.id, false);
        return { status: 'ok' };
      }

      try {
        if (desired) await this.addBack(conversation);
        else await this.provider.removeMembers(conversation.providerChannelId, [conversation.userLowId, conversation.userHighId]);
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        // Keep only the kind of failure: the library's own error could hold a token or request.
        await tx.query(
          `UPDATE chat_conversation_members SET sync_attempts = sync_attempts + 1, last_sync_error = $2
            WHERE conversation_id = $1::uuid AND synced_member <> $3`,
          [conversation.id, error.kind, desired],
        );
        this.logger.warn(`membership sync failed (${error.kind}); will be retried`);
        return { status: 'failed' };
      }
      await this.markSynced(tx, conversation.id, desired);
      return { status: 'ok' };
    });

    if (result.status === 'failed') this.scheduleRetry(conversation, attempt);
    return result;
  }

  /**
   * Put both people back in. Makes sure both users and the channel exist first, so a user or
   * channel that was lost at the chat service repairs itself instead of failing for ever.
   */
  private async addBack(conversation: ChatConversation): Promise<void> {
    const people = await this.conversations.manager.query(
      `SELECT id, name FROM users WHERE id = ANY($1::uuid[])`,
      [[conversation.userLowId, conversation.userHighId]],
    );
    for (const person of people as { id: string; name: string }[]) {
      await this.provider.upsertUser({ id: person.id, name: person.name.trim() ? person.name : 'Consnow user' });
    }
    await this.provider.ensureChannel({
      channelId: conversation.providerChannelId,
      memberIds: [conversation.userLowId, conversation.userHighId],
      createdBy: CHAT_SYSTEM_USER_ID,
    });
  }

  private markSynced(tx: { query: (sql: string, params: unknown[]) => Promise<unknown> }, conversationId: string, synced: boolean) {
    return tx.query(
      `UPDATE chat_conversation_members SET synced_member = $2, sync_attempts = 0, last_sync_error = NULL
        WHERE conversation_id = $1::uuid AND desired_member = $2`,
      [conversationId, synced],
    );
  }

  private scheduleRetry(conversation: ChatConversation, attempt: number): void {
    const { retryDelayMs } = this.options;
    if (retryDelayMs <= 0 || attempt >= MAX_QUICK_RETRIES || this.stopped) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void this.track(this.syncConversation(conversation, attempt + 1)).catch((error) =>
        this.logger.warn(`membership retry failed: ${error instanceof Error ? error.message : 'unknown error'}`),
      );
    }, retryDelayMs * 2 ** attempt);
    timer.unref();
    this.timers.add(timer);
  }
}
