// opens (creates, or finds) the chat of two friends, and makes sure the chat service has it

import { BadRequestException, ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { User } from '../entities/user.entity';
import { ChatPolicyService } from './chat-policy.service';
import { ConversationsService } from './conversations.service';
import { ChatProviderUser } from './entities/chat-provider-user.entity';
import { providerFailure } from './provider-errors';
import { CHAT_SYSTEM_USER_ID, MESSAGING_PROVIDER, MessagingProvider } from './provider/messaging-provider';
import { normalizeUserId } from './user-id';

export interface OpenConversationResponse {
  conversationId: string;
  provider: { type: string; channelId: string };
}

/** The same words for a stranger, a disconnected friend and an unknown user. */
const NOT_ALLOWED = 'You cannot chat with this user';
const FALLBACK_NAME = 'Consnow user';

@Injectable()
export class OpenConversationService {
  private readonly logger = new Logger(OpenConversationService.name);

  constructor(
    private readonly conversations: ConversationsService,
    private readonly policy: ChatPolicyService,
    @Inject(MESSAGING_PROVIDER) private readonly provider: MessagingProvider,
    @InjectRepository(ChatProviderUser) private readonly providerUsers: Repository<ChatProviderUser>,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  /**
   * `userId` comes from the verified login. `peerId` is untrusted input from the request.
   * Safe to repeat: the same pair always gets the same conversation and the same channel.
   */
  async open(userId: string, peerId: unknown): Promise<OpenConversationResponse> {
    const me = normalizeUserId(userId);
    const peer = normalizeUserId(peerId);
    if (!me || !peer || me === peer) throw new BadRequestException('peerId must be the id of another user');

    // 1. Our own record. Refuses (403) unless the two are connected friends right now.
    const conversation = await this.conversations.getOrCreate(me, peer);

    const people = await this.users.find({ where: { id: In([me, peer]) }, select: { id: true, name: true } });
    if (people.length !== 2) throw new ForbiddenException(NOT_ALLOWED);

    try {
      // 2. The chat service needs both users to exist before it can put them in a channel.
      for (const person of people) {
        await this.provider.upsertUser({ id: person.id, name: person.name.trim() ? person.name : FALLBACK_NAME });
        await this.providerUsers
          .createQueryBuilder()
          .insert()
          .values({ userId: person.id, provider: conversation.provider, providerUserId: person.id })
          .orIgnore()
          .execute();
      }
      // 3. The channel, made by the system user so neither friend owns it.
      await this.provider.ensureChannel({
        channelId: conversation.providerChannelId,
        memberIds: [me, peer],
        createdBy: CHAT_SYSTEM_USER_ID,
      });

      // 4. They may have disconnected while we were talking to the chat service. Look again,
      //    and if so take them out of the channel again before saying no.
      if (!(await this.policy.canChat(me, peer))) {
        await this.provider.removeMembers(conversation.providerChannelId, [me, peer]);
        throw new ForbiddenException(NOT_ALLOWED);
      }

      // 5. Record that the chat service now agrees with us.
      await this.providerUsers.manager.transaction(async (tx) => {
        await tx.query(
          `UPDATE chat_conversation_members SET synced_member = true, sync_attempts = 0, last_sync_error = NULL
            WHERE conversation_id = $1::uuid AND desired_member`,
          [conversation.id],
        );
        await tx.query(
          `UPDATE chat_conversations SET provider_created_at = COALESCE(provider_created_at, now()) WHERE id = $1::uuid`,
          [conversation.id],
        );
      });
    } catch (error) {
      throw providerFailure(error, this.logger, 'opening a conversation');
    }

    return { conversationId: conversation.id, provider: { type: conversation.provider, channelId: conversation.providerChannelId } };
  }
}
