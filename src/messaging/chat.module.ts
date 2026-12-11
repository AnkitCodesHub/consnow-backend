// load the two services above only when MESSEGING_ENABLED=true

import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Connection } from '../entities/connection.entity';
import { ChatPolicyService } from './chat-policy.service';
import { ConversationsService } from './conversations.service';
import { CHAT_ENTITIES } from './entities';
import { MessagingModule } from './messaging.module';

/** Chat's own code. Loaded only when MESSAGING_ENABLED=true (see `messagingModules`). */
@Module({
  imports: [MessagingModule, TypeOrmModule.forFeature([Connection, ...CHAT_ENTITIES])],
  providers: [ChatPolicyService, ConversationsService],
  exports: [ChatPolicyService, ConversationsService],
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
