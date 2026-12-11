// turns a chat-service failure into the HTTP answer the app sees

import { InternalServerErrorException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ProviderError } from './provider/messaging-provider';

/**
 * Returns the error to throw. A failure that may pass (timeout, down, rate limited) becomes
 * 503 "try again"; a rejected request is our bug and becomes a plain 500. Both messages are
 * generic. Only the kind is logged, never the error object, which could hold a token or
 * request details. Anything that is not a ProviderError is returned unchanged.
 */
export function providerFailure(error: unknown, logger: Logger, what: string): unknown {
  if (!(error instanceof ProviderError)) return error;
  logger.warn(`chat provider call failed while ${what} (${error.kind})`);
  if (error.retryable) return new ServiceUnavailableException('Chat is temporarily unavailable, try again shortly');
  return new InternalServerErrorException();
}
