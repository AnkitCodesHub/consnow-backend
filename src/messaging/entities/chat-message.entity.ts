import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, Unique } from 'typeorm';
import { ChatConversationMember } from './chat-conversation-member.entity';

/** Our copy of a message. The sender must be a member of the conversation. */
@Entity('chat_messages')
@Unique('uq_chat_messages_provider_id', ['providerMessageId'])
@Index('idx_chat_messages_conversation', ['conversationId', 'createdAt'])
export class ChatMessage {
  @PrimaryGeneratedColumn('uuid', { primaryKeyConstraintName: 'pk_chat_messages' })
  id: string;

  @Column({ name: 'conversation_id', type: 'uuid' })
  conversationId: string;

  @Column({ name: 'sender_id', type: 'uuid' })
  senderId: string;

  @Column({ name: 'provider_message_id', type: 'varchar', length: 128 })
  providerMessageId: string;

  /** Null once the message is deleted. */
  @Column({ type: 'text', nullable: true })
  text: string | null;

  /** The provider's times, not ours: older events can then be ignored. */
  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;

  @Column({ name: 'deleted_at', type: 'timestamptz', nullable: true })
  deletedAt: Date | null;

  @ManyToOne(() => ChatConversationMember, { onDelete: 'CASCADE' })
  @JoinColumn([
    { name: 'conversation_id', referencedColumnName: 'conversationId', foreignKeyConstraintName: 'fk_chat_messages_member' },
    { name: 'sender_id', referencedColumnName: 'userId' },
  ])
  sender?: ChatConversationMember;
}
