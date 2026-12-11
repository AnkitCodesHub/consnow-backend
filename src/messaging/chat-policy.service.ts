// checks whether the two conected users are allowed to chat with each other 

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { Connection } from '../entities/connection.entity';
import { isConnected, pairWhere } from '../connections/pair';
import { normalizeUserId } from './user-id';

/**
 * The one rule for chat: two users may chat exactly when they are connected friends.
 * It reuses the consent rule of the rest of the app (`isConnected`), so chat can never be
 * more generous than steps or activity. Anything unclear is a "no".
 */
@Injectable()
export class ChatPolicyService {
  constructor(@InjectRepository(Connection) private readonly connections: Repository<Connection>) {}

  /**
   * Pass `manager` to run the check inside a transaction you already hold (for example under
   * the pair lock), so the answer cannot change before you act on it.
   */
  async canChat(a: string, b: string, manager?: EntityManager): Promise<boolean> {
    const x = normalizeUserId(a);
    const y = normalizeUserId(b);
    if (!x || !y || x === y) return false;
    const repository = manager ? manager.getRepository(Connection) : this.connections;
    const rows = await repository.find({
      where: pairWhere(x, y),
      select: { id: true, status: true },
      loadEagerRelations: false,
    });
    return isConnected(rows);
  }
}
