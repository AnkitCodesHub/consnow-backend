import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { ChatConversationMember } from './chat-conversation-member.entity';

/** How far a member has read. The message id has no foreign key: the read can arrive first. */
@Entity('chat_read_state')
export class ChatReadState {
  @PrimaryColumn({ name: 'conversation_id', type: 'uuid', primaryKeyConstraintName: 'pk_chat_read_state' })
  conversationId: string;

  @PrimaryColumn({ name: 'user_id', type: 'uuid', primaryKeyConstraintName: 'pk_chat_read_state' })
  userId: string;

  @Column({ name: 'last_read_message_id', type: 'varchar', length: 128, nullable: true })
  lastReadMessageId: string | null;

  @Column({ name: 'last_read_at', type: 'timestamptz', nullable: true })
  lastReadAt: Date | null;

  @ManyToOne(() => ChatConversationMember, { onDelete: 'CASCADE' })
  @JoinColumn([
    { name: 'conversation_id', referencedColumnName: 'conversationId', foreignKeyConstraintName: 'fk_chat_read_state_member' },
    { name: 'user_id', referencedColumnName: 'userId' },
  ])
  member?: ChatConversationMember;
}
