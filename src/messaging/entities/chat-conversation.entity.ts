import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, Unique } from 'typeorm';
import { User } from '../../entities/user.entity';

/** The one chat of a pair of friends. The two ids are stored in order: low, then high. */
@Entity('chat_conversations')
@Check('chk_chat_conversations_pair', '"user_low_id" < "user_high_id"')
@Unique('uq_chat_conversations_pair', ['userLowId', 'userHighId'])
@Unique('uq_chat_conversations_channel', ['provider', 'providerChannelId'])
export class ChatConversation {
  @PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'pk_chat_conversations' })
  id: string;

  @Column({ name: 'user_low_id', type: 'uuid' })
  userLowId: string;

  @Index('idx_chat_conversations_high')
  @Column({ name: 'user_high_id', type: 'uuid' })
  userHighId: string;

  @Column({ type: 'varchar', length: 20 })
  provider: string;

  @Column({ name: 'provider_channel_id', type: 'varchar', length: 64 })
  providerChannelId: string;

  /** Null until the provider has the channel. */
  @Column({ name: 'provider_created_at', type: 'timestamptz', nullable: true })
  providerCreatedAt: Date | null;

  @Column({ name: 'last_message_at', type: 'timestamptz', nullable: true })
  lastMessageAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_low_id', foreignKeyConstraintName: 'fk_chat_conversations_low' })
  userLow?: User;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_high_id', foreignKeyConstraintName: 'fk_chat_conversations_high' })
  userHigh?: User;
}
