/**
 * An in-memory chat service for tests and for working without Stream.
 *
 * It follows the same contract as the real provider (see messaging-provider.contract.ts),
 * so code tested against it behaves the same with Stream. On top of that it can pretend that
 * the service is slow or failing, which a real service cannot do on demand.
 */
import { createHmac } from 'node:crypto';
import {
  assertValidId,
  assertValidName,
  assertValidTtl,
  ChatUser,
  EnsureChannelInput,
  MessagingProvider,
  ProviderError,
  ProviderErrorKind,
  UserToken,
  validIdList,
} from './messaging-provider';

/** Only used to sign the fake tokens. They are worthless outside tests. */
const FAKE_SIGNING_KEY = 'fake-provider-signing-key';

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export class FakeMessagingProvider implements MessagingProvider {
  /** Users that exist: id -> name. */
  private readonly users = new Map<string, string>();
  /** Channels that exist: channel id -> ids of its members. */
  private readonly channels = new Map<string, Set<string>>();
  /** Failures waiting to be used up, one per call. */
  private readonly pendingFailures: ProviderErrorKind[] = [];
  private delayMs = 0;

  // ── Controls for tests ──────────────────────────────────────────────────

  /** Make the next `times` calls fail with this kind of error (then calls work again). */
  failNext(kind: ProviderErrorKind, times = 1): void {
    for (let i = 0; i < times; i++) this.pendingFailures.push(kind);
  }

  /** Make every call take this many milliseconds longer. */
  setDelay(ms: number): void {
    this.delayMs = ms;
  }

  /** For tests: the name this user has at the provider, or undefined if the user does not exist. */
  userName(id: string): string | undefined {
    return this.users.get(id);
  }

  /** For tests: the members of a channel, or undefined if the channel does not exist. */
  channelMembers(channelId: string): string[] | undefined {
    const members = this.channels.get(channelId);
    return members ? [...members].sort() : undefined;
  }

  /** For tests: how many users exist. */
  userCount(): number {
    return this.users.size;
  }

  // ── The provider contract ───────────────────────────────────────────────

  async upsertUser(user: ChatUser): Promise<void> {
    await this.enter();
    assertValidId(user.id);
    assertValidName(user.name);
    this.users.set(user.id, user.name);
  }

  async createUserToken(userId: string, ttlSeconds: number): Promise<UserToken> {
    await this.enter();
    assertValidId(userId);
    assertValidTtl(ttlSeconds);
    // A real, signed token with the same claims Stream uses, so tests can read it the same way.
    const issuedAt = Math.floor(Date.now() / 1000);
    const expiresAtSeconds = issuedAt + ttlSeconds;
    const head = base64url({ alg: 'HS256', typ: 'JWT' });
    const body = base64url({ user_id: userId, iat: issuedAt, exp: expiresAtSeconds });
    const signature = createHmac('sha256', FAKE_SIGNING_KEY).update(`${head}.${body}`).digest('base64url');
    return { token: `${head}.${body}.${signature}`, expiresAt: new Date(expiresAtSeconds * 1000) };
  }

  async ensureChannel(input: EnsureChannelInput): Promise<void> {
    await this.enter();
    assertValidId(input.channelId);
    assertValidId(input.createdBy);
    const memberIds = validIdList(input.memberIds);
    if (memberIds.length === 0) throw new ProviderError('rejected'); // a channel nobody is in is a mistake
    this.requireUsers(memberIds);
    // Like the real service, the creator is made on the spot if it does not exist yet.
    if (!this.users.has(input.createdBy)) this.users.set(input.createdBy, 'Consnow');
    const members = this.channels.get(input.channelId) ?? new Set<string>();
    memberIds.forEach((id) => members.add(id));
    this.channels.set(input.channelId, members);
  }

  async addMembers(channelId: string, userIds: string[]): Promise<void> {
    await this.enter();
    assertValidId(channelId);
    const ids = validIdList(userIds);
    if (ids.length === 0) return;
    const members = this.channels.get(channelId);
    if (!members) throw new ProviderError('rejected'); // adding to nothing is a mistake
    this.requireUsers(ids);
    ids.forEach((id) => members.add(id));
  }

  async removeMembers(channelId: string, userIds: string[]): Promise<void> {
    await this.enter();
    assertValidId(channelId);
    const ids = validIdList(userIds);
    // No channel or no such member: there is nothing to remove, which is the wanted end state.
    const members = this.channels.get(channelId);
    ids.forEach((id) => members?.delete(id));
  }

  async deleteChannel(channelId: string): Promise<void> {
    await this.enter();
    assertValidId(channelId);
    this.channels.delete(channelId);
  }

  async deleteUser(userId: string): Promise<void> {
    await this.enter();
    assertValidId(userId);
    this.users.delete(userId);
    // Like the real call (delete_conversation_channels), the chats the user was in go too.
    for (const [channelId, members] of this.channels) {
      if (members.has(userId)) this.channels.delete(channelId);
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  /**
   * Runs at the start of every call. Takes the next planned failure (if any) at once, so
   * "fail the next 3 calls" counts calls in the order they were made, then waits for the
   * delay, then throws.
   */
  private async enter(): Promise<void> {
    const failure = this.pendingFailures.shift();
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (failure) throw new ProviderError(failure);
  }

  private requireUsers(ids: string[]): void {
    if (ids.some((id) => !this.users.has(id))) throw new ProviderError('rejected');
  }
}
