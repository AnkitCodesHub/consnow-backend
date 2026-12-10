import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryColumn, Unique } from 'typeorm';
import { User } from '../../entities/user.entity';

/** Who a Consnow user is at the chat provider. */
@Entity('chat_provider_users')
@Unique('uq_chat_provider_users_provider_id', ['provider', 'providerUserId'])
export class ChatProviderUser {
  @PrimaryColumn({ name: 'user_id', type: 'uuid', primaryKeyConstraintName: 'pk_chat_provider_users' })
  userId: string;

  @PrimaryColumn({ type: 'varchar', length: 20, primaryKeyConstraintName: 'pk_chat_provider_users' })
  provider: string;

  @Column({ name: 'provider_user_id', type: 'varchar', length: 64 })
  providerUserId: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id', foreignKeyConstraintName: 'fk_chat_provider_users_user' })
  user?: User;
}
