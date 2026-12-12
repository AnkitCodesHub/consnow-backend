import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { ChatWebhookEvent } from './entities/chat-webhook-event.entity';
import { InvalidEventError, MirrorEvent, parseInboxEvent } from './inbox-events';

export const INBOX_PROCESSOR_OPTIONS = Symbol('INBOX_PROCESSOR_OPTIONS');

export interface InboxProcessorOptions {
  /** How often the inbox is checked. 0 = never on a timer (tests). */
  intervalMs: number;
  /** Base of the wait before a failed event is tried again (doubles each time). */
  retryBaseMs: number;
  /** Process an event right after the webhook stored it. */
  kickOnReceive: boolean;
  /** Tests only: runs before each event is applied, and may throw. */
  beforeApply?: (event: { id: string; type: string }) => void | Promise<void>;
}

export const DEFAULT_INBOX_PROCESSOR_OPTIONS: InboxProcessorOptions = {
  intervalMs: 10_000,
  retryBaseMs: 5_000,
  kickOnReceive: true,
};

export interface DrainResult {
  /** Events that changed the mirror. */
  mirrored: number;
  /** Events that were read and left out on purpose (not ours, not a member, ...). */
  skipped: number;
  /** Events that failed and will be tried again. */
  retried: number;
  /** Events given up on. */
  dead: number;
}

/** Tries per event before it is given up on. With the doubling wait this is about 10 minutes of trying. */
const MAX_ATTEMPTS = 8;
const MAX_WAIT_MS = 10 * 60_000;
/** How long finished and given-up events are kept. They hold message text, so not longer than needed. */
const KEEP_DONE_DAYS = 7;
const KEEP_DEAD_DAYS = 30;
const CLEANUP_EVERY_MS = 60 * 60_000;

type Outcome = 'empty' | 'mirrored' | 'skipped' | 'retried' | 'dead';

/**
 * The mirror: reads events from the inbox (filled by the webhook, B9) and copies messages and
 * read marks into chat_messages and chat_read_state, so the backend has its own copy of the chat.
 *
 * Safe by construction:
 *  - One event per database transaction. The event row is locked with FOR UPDATE SKIP LOCKED, so
 *    any number of processors (or servers) can work at once and never take the same event.
 *  - If the server dies mid-event the transaction is rolled back: the event is still "pending"
 *    and is simply picked up again. Nothing is half applied.
 *  - Events arrive in any order and more than once, so every write is an "upsert" with a rule
 *    about which version wins (see apply): an edit only counts if it is newer, a deleted message
 *    stays deleted, and a read cursor only moves forward.
 *  - A failing event is retried with a growing wait and finally set to "dead". It never blocks
 *    the events behind it. Only the kind of failure is stored, never message text.
 */
@Injectable()
export class InboxProcessorService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(InboxProcessorService.name);
  private readonly options: InboxProcessorOptions;
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private kickPending = false;
  private stopped = false;
  private lastCleanup = 0;

  constructor(
    @InjectRepository(ChatWebhookEvent) private readonly inbox: Repository<ChatWebhookEvent>,
    @Optional() @Inject(INBOX_PROCESSOR_OPTIONS) options?: InboxProcessorOptions,
  ) {
    this.options = options ?? DEFAULT_INBOX_PROCESSOR_OPTIONS;
  }

  onApplicationBootstrap(): void {
    // Events left from before a restart are picked up straight away, in the background.
    if (this.options.intervalMs > 0) {
      this.kickNow();
      const timer = setInterval(() => this.kickNow(), this.options.intervalMs);
      timer.unref();
      this.timers.add(timer);
    }
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.timers.forEach((t) => clearInterval(t));
    this.timers.clear();
  }

  /** Resolves when every drain that has started has finished. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
  }

  /** Called by the webhook after it stored an event: process it now instead of at the next tick. */
  notifyReceived(): void {
    if (this.options.kickOnReceive) this.kickNow();
  }

  /** Starts a drain in the background. Several calls in the same moment share one. */
  private kickNow(): void {
    if (this.stopped || this.kickPending) return;
    this.kickPending = true;
    setImmediate(() => {
      this.kickPending = false;
      this.track(this.drain()).catch((error) => this.logger.warn(`inbox processing failed: ${error instanceof Error ? error.name : 'unknown error'}`));
    });
  }

  /** Processes every event that is due, one at a time, and tidies old rows now and then. */
  async drain(): Promise<DrainResult> {
    const result: DrainResult = { mirrored: 0, skipped: 0, retried: 0, dead: 0 };
    for (;;) {
      if (this.stopped) break;
      const outcome = await this.processOne();
      if (outcome === 'empty') break;
      result[outcome] += 1;
    }
    if (Date.now() - this.lastCleanup > CLEANUP_EVERY_MS) {
      this.lastCleanup = Date.now();
      await this.cleanup().catch(() => undefined);
    }
    return result;
  }

  /** Removes finished events after 7 days and given-up ones after 30. Pending events are never removed. */
  async cleanup(): Promise<void> {
    await this.inbox.query(
      `DELETE FROM chat_webhook_inbox
        WHERE (status = 'done' AND processed_at < now() - ($1 || ' days')::interval)
           OR (status = 'dead' AND received_at < now() - ($2 || ' days')::interval)`,
      [String(KEEP_DONE_DAYS), String(KEEP_DEAD_DAYS)],
    );
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inflight.add(work);
    const done = () => this.inflight.delete(work);
    work.then(done, done);
    return work;
  }

  /** Takes the next due event, applies it, and records what happened: all in one transaction. */
  private processOne(): Promise<Outcome> {
    return this.inbox.manager.transaction(async (tx): Promise<Outcome> => {
      const [row] = await tx.query(
        `SELECT id, event_type, payload, attempts FROM chat_webhook_inbox
          WHERE status = 'pending' AND next_attempt_at <= now()
          ORDER BY id LIMIT 1
          FOR UPDATE SKIP LOCKED`,
      );
      if (!row) return 'empty';

      try {
        await this.options.beforeApply?.({ id: String(row.id), type: row.event_type });
        const event = parseInboxEvent(row.event_type, row.payload);
        // A nested transaction is a savepoint: if applying fails, its writes vanish but ours stay.
        const applied = event ? await tx.transaction((inner) => this.apply(inner, event)) : false;
        await tx.query(`UPDATE chat_webhook_inbox SET status = 'done', processed_at = now(), last_error = NULL WHERE id = $1`, [row.id]);
        return applied ? 'mirrored' : 'skipped';
      } catch (error) {
        return this.recordFailure(tx, row, error);
      }
    });
  }

  private async recordFailure(tx: EntityManager, row: { id: string; attempts: number }, error: unknown): Promise<Outcome> {
    const attempts = row.attempts + 1;
    // Only the kind of failure is stored. The error text of the database can quote the data.
    const kind = error instanceof InvalidEventError ? `invalid_event: ${error.reason}` : `failed: ${error instanceof Error ? error.name : 'unknown'}`;
    const giveUp = error instanceof InvalidEventError || attempts >= MAX_ATTEMPTS;
    if (giveUp) {
      await tx.query(`UPDATE chat_webhook_inbox SET status = 'dead', attempts = $2, last_error = $3, processed_at = now() WHERE id = $1`, [row.id, attempts, kind]);
      return 'dead';
    }
    const waitMs = Math.min(this.options.retryBaseMs * 2 ** (attempts - 1), MAX_WAIT_MS);
    await tx.query(
      `UPDATE chat_webhook_inbox SET attempts = $2, last_error = $3, next_attempt_at = now() + ($4 || ' milliseconds')::interval WHERE id = $1`,
      [row.id, attempts, kind, String(waitMs)],
    );
    return 'retried';
  }

  /**
   * Writes one event into the mirror. Returns false when it was left out on purpose.
   * Times are passed as text, so Stream's microseconds are kept exactly.
   */
  private async apply(tx: EntityManager, event: MirrorEvent): Promise<boolean> {
    const userId = event.kind === 'read' ? event.userId : event.senderId;
    // Only members of the conversation are mirrored (the tables require it). Anyone else: skip.
    const member = await tx.query(`SELECT 1 FROM chat_conversation_members WHERE conversation_id = $1 AND user_id = $2`, [event.conversationId, userId]);
    if (member.length === 0) return false;

    if (event.kind === 'message') {
      // New or edited. Only wins over what we have if it is NEWER, and never over a deleted message.
      await tx.query(
        `INSERT INTO chat_messages (conversation_id, sender_id, provider_message_id, text, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz)
         ON CONFLICT (provider_message_id) DO UPDATE
            SET text = EXCLUDED.text, updated_at = EXCLUDED.updated_at
          WHERE chat_messages.deleted_at IS NULL AND EXCLUDED.updated_at > chat_messages.updated_at`,
        [event.conversationId, event.senderId, event.providerMessageId, event.text, event.createdAt, event.updatedAt],
      );
    } else if (event.kind === 'deleted') {
      // A delete is final and can arrive first: then it leaves a marker (no text) that blocks the message from appearing later.
      await tx.query(
        `INSERT INTO chat_messages (conversation_id, sender_id, provider_message_id, text, created_at, updated_at, deleted_at)
         VALUES ($1, $2, $3, NULL, $4::timestamptz, $5::timestamptz, $5::timestamptz)
         ON CONFLICT (provider_message_id) DO UPDATE
            SET text = NULL,
                deleted_at = COALESCE(chat_messages.deleted_at, EXCLUDED.deleted_at),
                updated_at = GREATEST(chat_messages.updated_at, EXCLUDED.updated_at)`,
        [event.conversationId, event.senderId, event.providerMessageId, event.createdAt, event.deletedAt],
      );
    } else {
      // The read cursor only moves forward.
      await tx.query(
        `INSERT INTO chat_read_state (conversation_id, user_id, last_read_message_id, last_read_at)
         VALUES ($1, $2, $3, $4::timestamptz)
         ON CONFLICT (conversation_id, user_id) DO UPDATE
            SET last_read_message_id = EXCLUDED.last_read_message_id, last_read_at = EXCLUDED.last_read_at
          WHERE chat_read_state.last_read_at IS NULL OR EXCLUDED.last_read_at > chat_read_state.last_read_at`,
        [event.conversationId, event.userId, event.lastReadMessageId, event.at],
      );
    }
    return true;
  }
}
