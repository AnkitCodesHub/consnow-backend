// refuses a signed-in user who calls a chat endpoint too often

import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRateLimiter } from './user-rate-limiter';

const LIMIT_KEY = 'chat-rate-limit';
const WINDOW_MS = 60_000;

/** Put on an endpoint: at most `limit` calls per minute for each signed-in user. */
export const ChatRateLimit = (limit: number) => SetMetadata(LIMIT_KEY, limit);

/**
 * Counts per user, not per IP address, so a family on one Wi-Fi does not share a limit.
 * It must run AFTER JwtAuthGuard (list it second in @UseGuards): it needs `request.user`.
 * Calls refused by the JWT check never reach it, so they use up nobody's allowance.
 */
@Injectable()
export class ChatRateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: UserRateLimiter,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const limit = this.reflector.get<number | undefined>(LIMIT_KEY, context.getHandler());
    if (limit === undefined) return true;
    const userId: unknown = context.switchToHttp().getRequest<{ user?: { id?: unknown } }>().user?.id;
    // Not signed in: should not happen after JwtAuthGuard, and if it does, refuse.
    if (typeof userId !== 'string') throw new UnauthorizedException();
    // The endpoint is part of the key, so each endpoint has its own allowance.
    const key = `${context.getClass().name}.${context.getHandler().name}:${userId}`;
    if (!this.limiter.allow(key, limit, WINDOW_MS)) {
      throw new HttpException('Too many requests, try again in a minute', HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
