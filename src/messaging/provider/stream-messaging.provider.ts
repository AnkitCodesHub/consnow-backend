/**
 * The real chat service: Stream. This is the ONLY file in the backend that imports Stream's
 * library (a test and a lint rule both enforce that), so the rest of the code never depends on it.
 *
 * What it adds on top of Stream's library:
 *  - the same checks as the fake, so bad input is refused before anything is sent;
 *  - a time limit on every call (default 5 seconds);
 *  - every failure turned into a ProviderError that says what kind of failure it was and
 *    never contains the secret or a token (Stream's own errors can, because they carry the request);
 *  - safe repeats: asking twice for the same thing is fine.
 */
import { StreamChat } from 'stream-chat';
import { Secret } from '../messaging.config';
import { ChannelTypeState, CONSNOW_DM_TYPE_NAME, consnowDmDefinition, diffChannelType } from './channel-type';
import {
  assertValidId,
  assertValidName,
  assertValidTtl,
  CHAT_SYSTEM_USER_ID,
  ChatUser,
  EnsureChannelInput,
  MessagingProvider,
  ProviderError,
  UserToken,
  validIdList,
} from './messaging-provider';

/** The part of one Stream channel we use. Small on purpose, so tests can stand in for it. */
export interface StreamChannelLike {
  create(): Promise<unknown>;
  addMembers(ids: string[]): Promise<unknown>;
  removeMembers(ids: string[]): Promise<unknown>;
  delete(): Promise<unknown>;
}

/** The part of Stream's client we use. The real StreamChat client fits this shape. */
export interface StreamClientLike {
  upsertUser(user: { id: string; name?: string }): Promise<unknown>;
  createToken(userId: string, exp?: number, iat?: number): string;
  deleteUser(
    userId: string,
    params?: { hard_delete?: boolean; mark_messages_deleted?: boolean; delete_conversation_channels?: boolean },
  ): Promise<unknown>;
  channel(type: string, id: string, data?: { members?: string[]; created_by_id?: string }): StreamChannelLike;
  getChannelType(name: string): Promise<ChannelTypeState>;
  createChannelType(data: Record<string, unknown>): Promise<unknown>;
  updateChannelType(name: string, data: Record<string, unknown>): Promise<unknown>;
}

export interface StreamProviderOptions {
  apiKey: string;
  apiSecret: Secret;
  /** The kind of channel to create. "consnow_dm" is ours (made in step B8). */
  channelType?: string;
  /** How long one call may take before it counts as a timeout. */
  timeoutMs?: number;
  /** For tests only: a stand-in for Stream's client. */
  client?: StreamClientLike;
  /** For tests only: send the real client to another address, for example one nobody listens on. */
  baseUrl?: string;
}

export const DEFAULT_CHANNEL_TYPE = 'consnow_dm';
export const DEFAULT_TIMEOUT_MS = 5000;

/** Network error codes that mean "took too long". */
const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT']);

/** Reads one field of something that may or may not be an object, without trusting its type. */
function field(source: unknown, key: string): unknown {
  return typeof source === 'object' && source !== null ? Reflect.get(source, key) : undefined;
}

/**
 * Turns whatever Stream's library (or the network) threw into a ProviderError.
 * Only the kind and the HTTP status survive: nothing else of the original error is kept.
 */
export function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;

  // The library puts the HTTP status on the error, axios puts it on error.response.
  const rawStatus = field(error, 'status') ?? field(field(error, 'response'), 'status');
  const status = typeof rawStatus === 'number' ? rawStatus : undefined;
  const code = field(error, 'code');
  const message = field(error, 'message');

  if (status === 429) return new ProviderError('rate_limited', status);
  if (status === 408) return new ProviderError('timeout', status);
  // 5xx: the service is having trouble, so trying later may work. Other codes: our request was wrong.
  if (status !== undefined) return new ProviderError(status >= 500 ? 'unavailable' : 'rejected', status);

  const timedOut =
    (typeof code === 'string' && TIMEOUT_CODES.has(code)) || (typeof message === 'string' && /timeout|timed out/i.test(message));
  if (timedOut) return new ProviderError('timeout');

  // No status and no timeout: connection refused, host not found, reset... or something unknown.
  // Treating all of it as "unavailable" means it is retried later, a safe default.
  return new ProviderError('unavailable');
}

export class StreamMessagingProvider implements MessagingProvider {
  private readonly client: StreamClientLike;
  private readonly channelType: string;
  private readonly timeoutMs: number;
  /** Creators already made at Stream (or being made), so we do not repeat that for every channel. */
  private readonly creators = new Map<string, Promise<void>>();

  constructor(options: StreamProviderOptions) {
    this.channelType = options.channelType ?? DEFAULT_CHANNEL_TYPE;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // The secret leaves its wrapper here, once, and goes only into the library's client.
    this.client =
      options.client ??
      new StreamChat(options.apiKey, options.apiSecret.reveal(), {
        timeout: this.timeoutMs,
        ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
      });
  }

  async upsertUser(user: ChatUser): Promise<void> {
    assertValidId(user.id);
    assertValidName(user.name);
    await this.call(() => this.client.upsertUser({ id: user.id, name: user.name }));
  }

  async createUserToken(userId: string, ttlSeconds: number): Promise<UserToken> {
    assertValidId(userId);
    assertValidTtl(ttlSeconds);
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAtSeconds = issuedAt + ttlSeconds;
    // Signing happens here on our server with the secret: no network call is made.
    const token = await this.call(async () => this.client.createToken(userId, expiresAtSeconds, issuedAt));
    return { token, expiresAt: new Date(expiresAtSeconds * 1000) };
  }

  async ensureChannel(input: EnsureChannelInput): Promise<void> {
    assertValidId(input.channelId);
    assertValidId(input.createdBy);
    const memberIds = validIdList(input.memberIds);
    if (memberIds.length === 0) throw new ProviderError('rejected'); // a channel nobody is in is a mistake

    await this.ensureCreator(input.createdBy);
    await this.call(async () => {
      const channel = this.client.channel(this.channelType, input.channelId, {
        members: memberIds,
        created_by_id: input.createdBy,
      });
      // Stream's "create" returns the channel if it already exists, so repeating is fine...
      await channel.create();
      // ...but for an existing channel it ignores the member list, so add them explicitly.
      await channel.addMembers(memberIds);
    });
  }

  async addMembers(channelId: string, userIds: string[]): Promise<void> {
    assertValidId(channelId);
    const ids = validIdList(userIds);
    if (ids.length === 0) return;
    // A missing channel or user comes back as an error: adding to something that is not there is a mistake.
    await this.call(() => this.client.channel(this.channelType, channelId).addMembers(ids));
  }

  async removeMembers(channelId: string, userIds: string[]): Promise<void> {
    assertValidId(channelId);
    const ids = validIdList(userIds);
    if (ids.length === 0) return;
    // "Not found" means there is nothing to remove, which is the end state we want.
    await this.ignoreNotFound(this.call(() => this.client.channel(this.channelType, channelId).removeMembers(ids)));
  }

  async deleteChannel(channelId: string): Promise<void> {
    assertValidId(channelId);
    await this.ignoreNotFound(this.call(() => this.client.channel(this.channelType, channelId).delete()));
  }

  async deleteUser(userId: string): Promise<void> {
    assertValidId(userId);
    await this.ignoreNotFound(
      this.call(() =>
        // "Hard" removes the user's data for good, and the chats the user was in go with them.
        this.client.deleteUser(userId, { hard_delete: true, mark_messages_deleted: true, delete_conversation_channels: true }),
      ),
    );
  }

  /**
   * Creates the channel type (or brings it back to the wanted rules) and says what it did.
   * Safe to run again: when nothing differs it writes nothing.
   */
  async ensureChannelType(): Promise<'created' | 'updated' | 'unchanged'> {
    const current = await this.readChannelType();
    if (current && diffChannelType(current).length === 0) return 'unchanged';

    if (!current) {
      await this.call(() => this.client.createChannelType({ name: CONSNOW_DM_TYPE_NAME, ...consnowDmDefinition() }));
      // Stream gives a new type some defaults of its own (the /giphy command, for example),
      // so look again and repair whatever is left over.
      const created = await this.readChannelType();
      if (created && diffChannelType(created).length === 0) return 'created';
    }
    await this.call(() => this.client.updateChannelType(CONSNOW_DM_TYPE_NAME, consnowDmDefinition()));
    return current ? 'updated' : 'created';
  }

  /** Lists how the channel type at Stream differs from the rules. Changes nothing. */
  async checkChannelType(): Promise<string[]> {
    const current = await this.readChannelType();
    if (!current) return [`channel type "${CONSNOW_DM_TYPE_NAME}" does not exist at Stream (missing)`];
    return diffChannelType(current);
  }

  /** The channel type as Stream has it, or null when it does not exist yet. */
  private async readChannelType(): Promise<ChannelTypeState | null> {
    try {
      return await this.call(() => this.client.getChannelType(CONSNOW_DM_TYPE_NAME));
    } catch (error) {
      if (error instanceof ProviderError && error.status === 404) return null;
      throw error;
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  /**
   * Makes sure the channel creator exists at Stream, once per provider. The pending promise is
   * kept, so channels made at the same moment share one request. A failure is not remembered.
   */
  private ensureCreator(id: string): Promise<void> {
    let ready = this.creators.get(id);
    if (!ready) {
      ready = this.call(() => this.client.upsertUser({ id, name: id === CHAT_SYSTEM_USER_ID ? 'Consnow' : id })).then(() => undefined);
      this.creators.set(id, ready);
      ready.catch(() => this.creators.delete(id));
    }
    return ready;
  }

  /**
   * Runs one request with the time limit and turns any failure into a ProviderError.
   * The timer is always cleared, so a finished call never keeps the program alive.
   */
  private async call<T>(request: () => Promise<T> | T): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const tooSlow = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProviderError('timeout')), this.timeoutMs);
    });
    try {
      return await Promise.race([Promise.resolve().then(request), tooSlow]);
    } catch (error) {
      throw toProviderError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Treats Stream's "404 not found" as success, for actions whose goal is "make it gone". */
  private async ignoreNotFound(pending: Promise<unknown>): Promise<void> {
    try {
      await pending;
    } catch (error) {
      if (!(error instanceof ProviderError && error.status === 404)) throw error;
    }
  }
}

/**
 * For tests only: does Stream's own library accept this webhook signature? Our own check
 * (webhook-signature.ts) is compared with it, so the two cannot quietly disagree.
 */
export function sdkAcceptsWebhookSignature(body: Buffer, signature: string, secret: string): boolean {
  return new StreamChat('unused-key', secret).verifyWebhook(body, signature);
}
