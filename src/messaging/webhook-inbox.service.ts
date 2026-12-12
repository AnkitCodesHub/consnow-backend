import { BadRequestException, Inject, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { Repository } from 'typeorm';
import { ChatWebhookEvent } from './entities/chat-webhook-event.entity';
import { InboxProcessorService } from './inbox-processor.service';
import { MessagingConfig } from './messaging.config';
import { MESSAGING_CONFIG } from './messaging.module';
import { isValidSignature, unpackBody } from './webhook-signature';

/**
 * The event types the mirror (step B10) needs. Stream calls us for everything that is switched
 * on at the app; anything else is acknowledged (so Stream does not retry it) and thrown away,
 * so we never keep data we have no use for.
 */
export const STORED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'message.new',
  'message.updated',
  'message.deleted',
  'message.read',
  'notification.mark_read',
]);

/**
 * Receives Stream's webhooks into the inbox table. It does ONLY that, quickly: check the
 * signature, write one row, answer. Processing the row is step B10's job, so a slow or failing
 * processor can never make Stream think we are down.
 *
 * Order of the checks matters: the signature is checked on the raw bytes BEFORE the body is
 * parsed, so an unsigned or forged request is stopped before any of its content is looked at.
 */
@Injectable()
export class WebhookInboxService {
  constructor(
    @InjectRepository(ChatWebhookEvent) private readonly inbox: Repository<ChatWebhookEvent>,
    @Inject(MESSAGING_CONFIG) private readonly config: MessagingConfig,
    // The mirror is told when something arrived. The webhook never waits for it and never fails because of it.
    @Optional() private readonly processor?: InboxProcessorService,
  ) {}

  /** Throws 401 for a bad signature or key, 400 for an unusable body. Returns normally when the event is stored or ignored. */
  async receive(rawBody: Buffer | undefined, signature: unknown, apiKeyHeader: unknown): Promise<void> {
    if (!this.config.enabled) throw new UnauthorizedException(); // cannot happen: the route only exists when chat is on
    const { apiKey, apiSecret } = this.config.stream;

    // No raw body means the request was not JSON, so there is nothing a signature could cover.
    if (!rawBody || rawBody.length === 0) throw new BadRequestException('Invalid webhook');

    let body: Buffer;
    try {
      body = unpackBody(rawBody);
    } catch {
      throw new BadRequestException('Invalid webhook');
    }

    // Same answer for every kind of failure, so a caller learns nothing about which check failed.
    if (!isValidSignature(body, signature, apiSecret.reveal())) throw new UnauthorizedException('Invalid signature');
    // The key is not secret, but a webhook meant for another Stream app is not ours.
    if (apiKeyHeader !== undefined && apiKeyHeader !== apiKey) throw new UnauthorizedException('Invalid signature');

    const type = parseType(body);
    if (!STORED_EVENT_TYPES.has(type)) return;

    // Stream sends no id inside the event. The "X-Webhook-Id" header is not covered by the signature,
    // so anyone could replay a real event under a new header. The hash of the signed bytes cannot be
    // changed without breaking the signature, and Stream's own retries send the same bytes.
    const eventId = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    await this.inbox
      .createQueryBuilder()
      .insert()
      .into(ChatWebhookEvent)
      .values({ provider: 'stream', eventId, eventType: type, payload: body.toString('utf8') })
      .orIgnore() // a repeat of the same event does nothing
      .execute();
    this.processor?.notifyReceived();
  }
}

/** The "type" of a signed event, or 400 if the body is not a JSON object with a text type. */
function parseType(body: Buffer): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    throw new BadRequestException('Invalid webhook');
  }
  const type = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? Reflect.get(parsed, 'type') : undefined;
  if (typeof type !== 'string' || type.length === 0 || type.length > 64) throw new BadRequestException('Invalid webhook');
  return type;
}
