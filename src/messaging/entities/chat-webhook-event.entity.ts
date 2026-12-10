import { Check, Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, Unique } from 'typeorm';

/** An event received from the provider, waiting to be processed. */
@Entity('chat_webhook_inbox')
@Unique('uq_chat_webhook_inbox_event', ['provider', 'eventId'])
@Check('chk_chat_webhook_inbox_status', `"status" IN ('pending', 'done', 'dead')`)
@Index('idx_chat_webhook_inbox_pending', ['nextAttemptAt'], { where: `"status" = 'pending'` })
export class ChatWebhookEvent {
  @PrimaryGeneratedColumn('increment', { type: 'bigint', primaryKeyConstraintName: 'pk_chat_webhook_inbox' })
  id: string;

  @Column({ type: 'varchar', length: 20 })
  provider: string;

  @Column({ name: 'event_id', type: 'varchar', length: 128 })
  eventId: string;

  @Column({ name: 'event_type', type: 'varchar', length: 64 })
  eventType: string;

  /** The raw body. Text, not jsonb, which refuses some characters. */
  @Column({ type: 'text' })
  payload: string;

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status: 'pending' | 'done' | 'dead';

  @Column({ type: 'integer', default: 0 })
  attempts: number;

  @Column({ name: 'next_attempt_at', type: 'timestamptz', default: () => 'now()' })
  nextAttemptAt: Date;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError: string | null;

  @CreateDateColumn({ name: 'received_at', type: 'timestamptz' })
  receivedAt: Date;

  @Column({ name: 'processed_at', type: 'timestamptz', nullable: true })
  processedAt: Date | null;
}
