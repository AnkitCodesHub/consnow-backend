/**
 * Test helper: the chat endpoints running over real HTTP, wired like ChatModule but with the
 * FakeMessagingProvider, so provider trouble can be simulated. Real JWT login, real PostgreSQL.
 * Import '../db-tests/test-jwt-secret' before this file's callers import AuthModule.
 */
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { databaseOptions } from '../database.config';
import { ChatController } from './chat.controller';
import { WebhookInboxService } from './webhook-inbox.service';
import { WebhooksController } from './webhooks.controller';
import { ChatPolicyService } from './chat-policy.service';
import { ChatRateLimitGuard } from './chat-rate-limit.guard';
import { ChatTokenService } from './chat-token.service';
import { ConversationsService } from './conversations.service';
import { ConnectionsModule } from '../connections/connections.module';
import { INBOX_PROCESSOR_OPTIONS, InboxProcessorOptions, InboxProcessorService } from './inbox-processor.service';
import { MEMBERSHIP_SYNC_OPTIONS, MembershipSyncOptions, MembershipSyncService } from './membership-sync.service';
import { OpenConversationService } from './open-conversation.service';
import { MessagingConfig, Secret } from './messaging.config';
import { MESSAGING_CONFIG } from './messaging.module';
import { FakeMessagingProvider } from './provider/fake-messaging.provider';
import { MESSAGING_PROVIDER, MessagingProvider } from './provider/messaging-provider';
import { UserRateLimiter } from './user-rate-limiter';

export const TEST_API_KEY = 'test-api-key-public';
export const TEST_API_SECRET = 'test-secret-must-never-leak';
export const TEST_TTL = 3600;

/** Tests drive the repair sweep and retries themselves, so by default no timers run. */
export const QUIET_SYNC: MembershipSyncOptions = { sweepIntervalMs: 0, retryDelayMs: 0, sweepOnStart: false };

/** Tests drive the inbox processor themselves, so by default it has no timer and no quick start. */
export const QUIET_INBOX: InboxProcessorOptions = { intervalMs: 0, retryBaseMs: 0, kickOnReceive: false };

export async function startChatApp<P extends MessagingProvider = FakeMessagingProvider>(
  ds: DataSource,
  providerOverride?: P,
  syncOptions: MembershipSyncOptions = QUIET_SYNC,
  inboxOptions: InboxProcessorOptions = QUIET_INBOX,
) {
  const provider = (providerOverride ?? new FakeMessagingProvider()) as P;
  const config: MessagingConfig = {
    enabled: true,
    provider: 'stream',
    stream: { apiKey: TEST_API_KEY, apiSecret: new Secret(TEST_API_SECRET) },
    chatTokenTtlSeconds: TEST_TTL,
  };
  const url = (ds.options as { url: string }).url;
  const entities = databaseOptions().entities;
  @Module({
    imports: [
      TypeOrmModule.forRoot({ ...databaseOptions(), url, migrationsRun: false } as never),
      TypeOrmModule.forFeature(entities as never[]),
      AuthModule,
      ConnectionsModule,
    ],
    controllers: [ChatController, WebhooksController],
    providers: [
      ChatTokenService,
      ChatPolicyService,
      ConversationsService,
      OpenConversationService,
      MembershipSyncService,
      { provide: MEMBERSHIP_SYNC_OPTIONS, useValue: syncOptions },
      ChatRateLimitGuard,
      WebhookInboxService,
      InboxProcessorService,
      { provide: INBOX_PROCESSOR_OPTIONS, useValue: inboxOptions },
      UserRateLimiter,
      { provide: MESSAGING_CONFIG, useValue: config },
      { provide: MESSAGING_PROVIDER, useValue: provider },
    ],
  })
  class TestAppModule {}
  const app = await NestFactory.create<NestExpressApplication>(TestAppModule, { logger: false, rawBody: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  return { app, base: await app.getUrl(), provider };
}
