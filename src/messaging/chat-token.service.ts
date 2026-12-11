// gives a signed-in user the token their app needs to connect to the chat service

import { Inject, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ChatProviderUser } from './entities/chat-provider-user.entity';
import { MessagingConfig } from './messaging.config';
import { MESSAGING_CONFIG } from './messaging.module';
import { MembershipSyncService } from './membership-sync.service';
import { providerFailure } from './provider-errors';
import { MESSAGING_PROVIDER, MessagingProvider } from './provider/messaging-provider';
import { normalizeUserId } from './user-id';

/** What the app receives. `apiKey` is Stream's public key; the secret never leaves the server. */
export interface ChatTokenResponse {
  provider: string;
  apiKey: string;
  userId: string;
  token: string;
  expiresAt: string;
}

/** Used when a user's name is blank, because the chat service refuses an empty name. */
const FALLBACK_NAME = 'Consnow user';

@Injectable()
export class ChatTokenService {
  private readonly logger = new Logger(ChatTokenService.name);

  constructor(
    @Inject(MESSAGING_CONFIG) private readonly config: MessagingConfig,
    @Inject(MESSAGING_PROVIDER) private readonly provider: MessagingProvider,
    @InjectRepository(ChatProviderUser) private readonly providerUsers: Repository<ChatProviderUser>,
    private readonly membership: MembershipSyncService,
  ) {}

  /**
   * Makes sure the user exists at the chat service (created the first time, name refreshed
   * every time), then signs a token that expires. The user is always the caller: this method
   * takes the id from the verified login, never from the request.
   */
  async issue(user: { id: string; name: string }): Promise<ChatTokenResponse> {
    if (!this.config.enabled) throw new Error('Chat token requested while MESSAGING_ENABLED is not true');
    const userId = normalizeUserId(user.id);
    if (!userId) throw new InternalServerErrorException();
    const name = user.name.trim() ? user.name : FALLBACK_NAME;

    try {
      await this.provider.upsertUser({ id: userId, name });
      // Our own record that the user exists there. Written only after the provider said yes.
      await this.providerUsers
        .createQueryBuilder()
        .insert()
        .values({ userId, provider: this.config.provider, providerUserId: userId })
        .orIgnore()
        .execute();
      const { token, expiresAt } = await this.provider.createUserToken(userId, this.config.chatTokenTtlSeconds);
      // Repair this user's channels in the background (a disconnect we missed). The answer never waits for it.
      this.membership.reconcileUser(userId).catch(() => undefined);
      return {
        provider: this.config.provider,
        apiKey: this.config.stream.apiKey,
        userId,
        token,
        expiresAt: expiresAt.toISOString(),
      };
    } catch (error) {
      throw providerFailure(error, this.logger, 'issuing a token');
    }
  }
}
