// gives a signed-in user the token their app needs to connect to the chat service

import { Inject, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ChatProviderUser } from './entities/chat-provider-user.entity';
import { MessagingConfig } from './messaging.config';
import { MESSAGING_CONFIG } from './messaging.module';
import { MESSAGING_PROVIDER, MessagingProvider, ProviderError } from './provider/messaging-provider';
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
      return {
        provider: this.config.provider,
        apiKey: this.config.stream.apiKey,
        userId,
        token,
        expiresAt: expiresAt.toISOString(),
      };
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      // Log only the kind: never the error object, which could hold a token or request details.
      this.logger.warn(`chat provider call failed while issuing a token (${error.kind})`);
      if (error.retryable) throw new ServiceUnavailableException('Chat is temporarily unavailable, try again shortly');
      throw new InternalServerErrorException();
    }
  }
}
