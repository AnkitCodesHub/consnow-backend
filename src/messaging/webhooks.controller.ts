import { Controller, Headers, HttpCode, Post, Req, RawBodyRequest } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Request } from 'express';
import { WebhookInboxService } from './webhook-inbox.service';

/**
 * POST /webhooks/stream: where Stream sends events (messages, read marks).
 *
 * No login: Stream cannot log in. The credential is the HMAC signature in "X-Signature", checked
 * in WebhookInboxService. The general per-IP rate limit is off here, because Stream sends bursts
 * from a few addresses and a 429 would make it retry; a request without a valid signature costs
 * one HMAC and is never written anywhere.
 */
@Controller('webhooks')
@SkipThrottle()
export class WebhooksController {
  constructor(private readonly inbox: WebhookInboxService) {}

  @Post('stream')
  @HttpCode(200)
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-signature') signature: unknown,
    @Headers('x-api-key') apiKey: unknown,
  ): Promise<{ ok: true }> {
    await this.inbox.receive(req.rawBody, signature, apiKey);
    return { ok: true };
  }
}
