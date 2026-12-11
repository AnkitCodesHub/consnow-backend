// makes one conversation per pair the same one from either side 

import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { Repository } from 'typeorm';
import { pairLockKey } from '../connections/pair';
import { ChatPolicyService } from './chat-policy.service';
import { ChatConversation } from './entities/chat-conversation.entity';
import { MessagingProviderName } from './messaging.config';
import { normalizeUserId } from './user-id';

/** Which provider new conversations belong to. Becomes a setting when the provider code arrives (B4). */
const PROVIDER: MessagingProviderName = 'stream';

/** One answer for every kind of refusal, so a caller cannot tell a stranger from an unknown user. */
const NOT_ALLOWED = 'You cannot chat with this user';

export interface ConversationRef {
  id: string;
  provider: string;
  providerChannelId: string;
  /** True only for the call that created it. */
  created: boolean;
}

/**
 * The chat of a pair of friends: one row per pair, however many times or from whichever side
 * it is asked for. Only a database record: the provider channel is made later (B6).
 */
@Injectable()
export class ConversationsService {
  constructor(
    @InjectRepository(ChatConversation) private readonly conversations: Repository<ChatConversation>,
    private readonly policy: ChatPolicyService,
  ) {}

  async getOrCreate(userId: string, peerId: string): Promise<ConversationRef> {
    const a = normalizeUserId(userId);
    const b = normalizeUserId(peerId);
    if (!a || !b || a === b) throw new ForbiddenException(NOT_ALLOWED);
    const [low, high] = a < b ? [a, b] : [b, a];

    return this.conversations.manager.transaction('READ COMMITTED', async (tx) => {
      // The same lock the friendship code takes. A disconnect and this call run one after the
      // other, so we never create a chat for a pair that has just been disconnected.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [pairLockKey(a, b)]);
      if (!(await this.policy.canChat(a, b, tx))) throw new ForbiddenException(NOT_ALLOWED);

      // The provider channel id is the conversation id, so one value names both.
      const id = randomUUID();
      const inserted = await tx.query(
        `INSERT INTO chat_conversations (id, user_low_id, user_high_id, provider, provider_channel_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $1::text)
         ON CONFLICT (user_low_id, user_high_id) DO NOTHING
         RETURNING id`,
        [id, low, high, PROVIDER],
      );
      const [existing] = await tx.query(
        `SELECT id, provider, provider_channel_id FROM chat_conversations
          WHERE user_low_id = $1 AND user_high_id = $2`,
        [low, high],
      );
      // Both friends belong to it from the start. The provider catches up later (B7).
      await tx.query(
        `INSERT INTO chat_conversation_members (conversation_id, user_id, desired_member)
         SELECT $1::uuid, u, true FROM unnest($2::uuid[]) AS u
         ON CONFLICT (conversation_id, user_id) DO NOTHING`,
        [existing.id, [low, high]],
      );
      return {
        id: existing.id,
        provider: existing.provider,
        providerChannelId: existing.provider_channel_id,
        created: inserted.length > 0,
      };
    });
  }
}
