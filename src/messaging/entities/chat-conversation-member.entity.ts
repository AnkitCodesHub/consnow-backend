import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { User } from '../../entities/user.entity';
import { ChatConversation } from './chat-conversation.entity';

/** Whether a user should be in a chat (friendship) and whether the provider agrees. */
@Entity('chat_conversation_members')
@Index('idx_chat_members_unsynced', ['conversationId'], { where: '"desired_member" <> "synced_member"' })
export class ChatConversationMember {
  @PrimaryColumn({ name: 'conversation_id', type: 'uuid', primaryKeyConstraintName: 'pk_chat_members' })
  conversationId: string;

  @PrimaryColumn({ name: 'user_id', type: 'uuid', primaryKeyConstraintName: 'pk_chat_members' })
  userId: string;

  @Column({ name: 'desired_member', type: 'boolean' })
  desiredMember: boolean;

  @Column({ name: 'synced_member', type: 'boolean', default: false })
  syncedMember: boolean;

  @Column({ name: 'sync_attempts', type: 'integer', default: 0 })
  syncAttempts: number;

  @Column({ name: 'last_sync_error', type: 'text', nullable: true })
  lastSyncError: string | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;

  @ManyToOne(() => ChatConversation, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'conversation_id', foreignKeyConstraintName: 'fk_chat_members_conversation' })
  conversation?: ChatConversation;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id', foreignKeyConstraintName: 'fk_chat_members_user' })
  user?: User;
}
