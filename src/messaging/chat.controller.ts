// POST /chat/token: the only chat endpoint for now

import { Controller, Header, Post, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ChatRateLimit, ChatRateLimitGuard } from './chat-rate-limit.guard';
import { ChatTokenResponse, ChatTokenService } from './chat-token.service';

/** Allowed calls per user per minute (spec 05). */
export const CHAT_TOKEN_LIMIT_PER_MINUTE = 20;

/**
 * POST /chat/token   no body       → { provider, apiKey, userId, token, expiresAt }
 * Guard order matters: sign-in first, then the per-user limit.
 */
@Controller('chat')
@UseGuards(JwtAuthGuard, ChatRateLimitGuard)
export class ChatController {
  constructor(private readonly tokens: ChatTokenService) {}

  @Post('token')
  @ChatRateLimit(CHAT_TOKEN_LIMIT_PER_MINUTE)
  // The answer holds a login token for the chat service: no browser or proxy may keep a copy.
  @Header('Cache-Control', 'no-store')
  token(@Request() req: { user: { id: string; name: string } }): Promise<ChatTokenResponse> {
    // The user comes from the verified JWT. Nothing in the body or the URL is read.
    return this.tokens.issue({ id: req.user.id, name: req.user.name });
  }
}
