/**
 * The "chat service" as the rest of the backend sees it.
 *
 * Consnow does not talk to Stream directly anywhere except in one file. Everything else
 * (token, opening a conversation, keeping members in step with friendships) uses this
 * interface, so the chat service could be replaced later without touching that code.
 *
 * Two versions exist: FakeMessagingProvider (in memory, for tests) and
 * StreamMessagingProvider (the real one).
 */

/** Name under which the chosen provider is handed out by Nest's dependency injection. */
export const MESSAGING_PROVIDER = Symbol('MESSAGING_PROVIDER');

/**
 * The user that "owns" every channel, so neither friend is the owner and neither can
 * change the channel's settings. The provider creates this user by itself when needed.
 */
export const CHAT_SYSTEM_USER_ID = 'consnow-system';

/**
 * Why a call failed. Callers decide what to do from this:
 *  - timeout       the provider took too long          (try again later)
 *  - rate_limited  we asked too often                  (try again later)
 *  - unavailable   the provider is down or unreachable (try again later)
 *  - rejected      the request itself is wrong         (retrying will not help)
 */
export type ProviderErrorKind = 'timeout' | 'rate_limited' | 'unavailable' | 'rejected';

/**
 * The only error a provider throws. It deliberately carries no "cause": the original error
 * of the Stream library can contain the request, and with it the secret or a user token.
 * Only the kind and the HTTP status (a number) are kept.
 */
export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    readonly status?: number,
  ) {
    super(`Chat provider call failed (${kind}${status ? `, HTTP ${status}` : ''})`);
    this.name = 'ProviderError';
  }

  /** True when trying again later might work. Only a "rejected" request is hopeless. */
  get retryable(): boolean {
    return this.kind !== 'rejected';
  }
}

export interface ChatUser {
  /** The Consnow user id (a UUID). */
  id: string;
  /** Shown to the other person in the chat. At most 100 characters, like `users.name`. */
  name: string;
}

export interface UserToken {
  /** The signed token the app uses to connect to the provider. Treat it as a password. */
  token: string;
  /** When the token stops working. */
  expiresAt: Date;
}

export interface EnsureChannelInput {
  /** The provider's channel id. B3 uses the conversation id. */
  channelId: string;
  /** Everyone who should be in the channel. They must already exist (see upsertUser). */
  memberIds: string[];
  /** Who creates the channel. Normally CHAT_SYSTEM_USER_ID. The provider creates it if missing. */
  createdBy: string;
}

/**
 * Every action can be repeated safely: doing it twice leaves the same result as doing it once.
 * That lets callers retry after a failure without checking what already happened.
 */
export interface MessagingProvider {
  /** Make sure the user exists at the provider, with this name. */
  upsertUser(user: ChatUser): Promise<void>;

  /** Make a token for this user that stops working after `ttlSeconds` (1 to 86,400). */
  createUserToken(userId: string, ttlSeconds: number): Promise<UserToken>;

  /** Make sure the channel exists and every listed member is in it. */
  ensureChannel(input: EnsureChannelInput): Promise<void>;

  /** Add people to an existing channel. Refused if the channel or a user does not exist. */
  addMembers(channelId: string, userIds: string[]): Promise<void>;

  /** Remove people. Nothing happens for someone who is not a member or a channel that is gone. */
  removeMembers(channelId: string, userIds: string[]): Promise<void>;

  /** Delete the channel and its messages. Nothing happens if it is already gone. */
  deleteChannel(channelId: string): Promise<void>;

  /** Delete the user. Nothing happens if already gone. (Used for account deletion, step B13.) */
  deleteUser(userId: string): Promise<void>;
}

// ── Checks shared by every provider, so the fake and the real one refuse the same input ──

/** Letters, digits, "@", "_" and "-", up to 64 characters: what Stream accepts and UUIDs fit. */
const ID_PATTERN = /^[A-Za-z0-9@_-]{1,64}$/;
export const MAX_NAME_LENGTH = 100;
export const MAX_TOKEN_TTL_SECONDS = 86_400;
export const MAX_MEMBERS = 100;

export function assertValidId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new ProviderError('rejected');
}

export function assertValidName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || name.trim().length === 0 || [...name].length > MAX_NAME_LENGTH) {
    throw new ProviderError('rejected');
  }
}

export function assertValidTtl(ttl: unknown): asserts ttl is number {
  if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TOKEN_TTL_SECONDS) {
    throw new ProviderError('rejected');
  }
}

/** Checks a list of ids and returns it without duplicates. An empty list is allowed here. */
export function validIdList(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length > MAX_MEMBERS) throw new ProviderError('rejected');
  ids.forEach(assertValidId);
  return [...new Set(ids as string[])];
}
