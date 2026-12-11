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
import { ChatPolicyService } from './chat-policy.service';
import { ChatRateLimitGuard } from './chat-rate-limit.guard';
import { ChatTokenService } from './chat-token.service';
import { ConversationsService } from './conversations.service';
import { OpenConversationService } from './open-conversation.service';
import { MessagingConfig, Secret } from './messaging.config';
import { MESSAGING_CONFIG } from './messaging.module';
import { FakeMessagingProvider } from './provider/fake-messaging.provider';
import { MESSAGING_PROVIDER, MessagingProvider } from './provider/messaging-provider';
import { UserRateLimiter } from './user-rate-limiter';

export const TEST_API_KEY = 'test-api-key-public';
export const TEST_API_SECRET = 'test-secret-must-never-leak';
export const TEST_TTL = 3600;

export async function startChatApp<P extends MessagingProvider = FakeMessagingProvider>(ds: DataSource, providerOverride?: P) {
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
    ],
    controllers: [ChatController],
    providers: [
      ChatTokenService,
      ChatPolicyService,
      ConversationsService,
      OpenConversationService,
      ChatRateLimitGuard,
      UserRateLimiter,
      { provide: MESSAGING_CONFIG, useValue: config },
      { provide: MESSAGING_PROVIDER, useValue: provider },
    ],
  })
  class TestAppModule {}
  const app = await NestFactory.create<NestExpressApplication>(TestAppModule, { logger: false });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(0, '127.0.0.1');
  return { app, base: await app.getUrl(), provider };
}
