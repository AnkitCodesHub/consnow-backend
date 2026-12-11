// load the two services above only when MESSEGING_ENABLED=true

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Connection } from '../entities/connection.entity';
import { ChatPolicyService } from './chat-policy.service';
import { ConversationsService } from './conversations.service';
import { CHAT_ENTITIES } from './entities';
import { MESSAGING_CONFIG, MessagingModule } from './messaging.module';
import { createMessagingProvider } from './provider/create-provider';
import { MESSAGING_PROVIDER } from './provider/messaging-provider';

/** Chat's own code. Loaded only when MESSAGING_ENABLED=true (see `messagingModules`). */
@Module({
  imports: [MessagingModule, TypeOrmModule.forFeature([Connection, ...CHAT_ENTITIES])],
  providers: [
    ChatPolicyService,
    ConversationsService,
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
