import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
  Unique,
} from 'typeorm';
import { User } from './user.entity';

export enum ConnectionStatus {
  PENDING = 'pending',
  ACTIVE = 'active',
  REVOKED = 'revoked',
}

@Entity('connections')
@Unique(['userAId', 'userBId'])
// One row per unordered pair. An expression index TypeORM cannot describe: it is created by
// migration UniqueFriendshipPair, and this line stops synchronize from dropping it.
@Index('uq_connections_unordered_pair', { synchronize: false })
export class Connection {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => User, { eager: true })
  @JoinColumn({ name: 'user_a_id' })
  @Index()
  userA: User;

  @Column({ name: 'user_a_id' })
  userAId: string;

  @ManyToOne(() => User, { eager: true })
  @JoinColumn({ name: 'user_b_id' })
  @Index()
  userB: User;

  @Column({ name: 'user_b_id' })
  userBId: string;

  @Column({
    type: 'enum',
    enum: ConnectionStatus,
    default: ConnectionStatus.ACTIVE,
  })
  status: ConnectionStatus;

  /** Who tapped Disconnect (null while connected). Only they can Undo. */
  @Column({ name: 'disconnected_by', type: 'uuid', nullable: true })
  disconnectedBy: string | null;

  @Column({ name: 'disconnected_at', type: 'timestamptz', nullable: true })
  disconnectedAt: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
