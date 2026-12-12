// load the two services above only when MESSEGING_ENABLED=true

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Connection } from '../entities/connection.entity';
import { User } from '../entities/user.entity';
import { ConnectionsModule } from '../connections/connections.module';
import { MembershipSyncService } from './membership-sync.service';
import { ChatController } from './chat.controller';
import { InboxProcessorService } from './inbox-processor.service';
import { WebhookInboxService } from './webhook-inbox.service';
import { WebhooksController } from './webhooks.controller';
import { ChatPolicyService } from './chat-policy.service';
import { ChatRateLimitGuard } from './chat-rate-limit.guard';
import { ChatTokenService } from './chat-token.service';
import { ConversationsService } from './conversations.service';
import { CHAT_ENTITIES } from './entities';
import { MESSAGING_CONFIG, MessagingModule } from './messaging.module';
import { createMessagingProvider } from './provider/create-provider';
import { MESSAGING_PROVIDER } from './provider/messaging-provider';
import { OpenConversationService } from './open-conversation.service';
import { UserRateLimiter } from './user-rate-limiter';

/** Chat's own code. Loaded only when MESSAGING_ENABLED=true (see `messagingModules`). */
@Module({
  imports: [MessagingModule, ConnectionsModule, TypeOrmModule.forFeature([Connection, User, ...CHAT_ENTITIES])],
  controllers: [ChatController, WebhooksController],
  providers: [
    ChatPolicyService,
    ConversationsService,
    ChatTokenService,
    OpenConversationService,
    MembershipSyncService,
    ChatRateLimitGuard,
    WebhookInboxService,
    InboxProcessorService,
    UserRateLimiter,
    // The chat service (Stream), built from the validated settings. Code that needs it asks for
    // MESSAGING_PROVIDER and never imports Stream itself.
    { provide: MESSAGING_PROVIDER, inject: [MESSAGING_CONFIG], useFactory: createMessagingProvider },
  ],
  exports: [ChatPolicyService, ConversationsService, MESSAGING_PROVIDER],
})
export class ChatModule {}

/**
 * The modules AppModule imports for chat. The config module is always there: it validates the
 * settings, and stops the boot on a bad value. The chat module is added only for an exact
 * "true", so with chat off none of its code is loaded.
 */
export function messagingModules() {
  const on = process.env.MESSAGING_ENABLED?.trim().toLowerCase() === 'true';
  return on ? [MessagingModule, ChatModule] : [MessagingModule];
}
