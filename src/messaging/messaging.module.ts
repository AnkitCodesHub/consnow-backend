import { Module } from '@nestjs/common';
import { loadMessagingConfig } from './messaging.config';

/** Injection token for the validated MessagingConfig. */
export const MESSAGING_CONFIG = Symbol('MESSAGING_CONFIG');

/**
 * Chat. For now this only validates configuration at startup: with MESSAGING_ENABLED=true
 * and a missing/invalid setting, the server refuses to boot (a failed deploy is visible;
 * a server that boots with broken chat is not). Controllers and services arrive in later tasks.
 */
@Module({
  providers: [
    {
      provide: MESSAGING_CONFIG,
      useFactory: () => loadMessagingConfig(process.env),
    },
  ],
  exports: [MESSAGING_CONFIG],
})
export class MessagingModule {}
