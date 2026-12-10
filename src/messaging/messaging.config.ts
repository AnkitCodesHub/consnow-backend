import { inspect } from 'node:util';

/**
 * Messaging (chat) configuration, read once at startup.
 *
 * MESSAGING_ENABLED=true turns chat on. Anything other than true/false stops the server:
 * a typo like "yes" must not silently leave chat off (or on) in production.
 * When chat is off, no Stream setting is read, so a server with chat off never holds the secret.
 */

export const MESSAGING_PROVIDERS = ['stream'] as const;
export type MessagingProviderName = (typeof MESSAGING_PROVIDERS)[number];

export const DEFAULT_CHAT_TOKEN_TTL_SECONDS = 3600;
export const MIN_CHAT_TOKEN_TTL_SECONDS = 300;
export const MAX_CHAT_TOKEN_TTL_SECONDS = 86400;

/**
 * Holds a secret so that logging, JSON.stringify or string interpolation print
 * "[redacted]". The only way to get the value is an explicit reveal() call.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return '[redacted]';
  }

  toJSON(): string {
    return '[redacted]';
  }

  [inspect.custom](): string {
    return '[redacted]';
  }
}

export type MessagingConfig =
  | { enabled: false }
  | {
      enabled: true;
      provider: MessagingProviderName;
      stream: { apiKey: string; apiSecret: Secret };
      chatTokenTtlSeconds: number;
    };

/** Thrown at startup. Lists every problem at once; never includes a variable's value. */
export class MessagingConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid messaging configuration: ${problems.join('; ')}`);
    this.name = 'MessagingConfigError';
  }
}

export function loadMessagingConfig(env: NodeJS.ProcessEnv): MessagingConfig {
  const enabled = parseEnabledFlag(env.MESSAGING_ENABLED);
  if (!enabled) return { enabled: false };

  const problems: string[] = [];

  const providerRaw = env.MESSAGING_PROVIDER?.trim() || 'stream';
  const provider = MESSAGING_PROVIDERS.find((p) => p === providerRaw);
  if (!provider) {
    problems.push(`MESSAGING_PROVIDER must be one of: ${MESSAGING_PROVIDERS.join(', ')}`);
  }

  const apiKey = readCredential(env, 'STREAM_API_KEY', problems);
  const apiSecret = readCredential(env, 'STREAM_API_SECRET', problems);

  const ttl = parseTtl(env.CHAT_TOKEN_TTL_SECONDS);
  if (ttl === null) {
    problems.push(
      `CHAT_TOKEN_TTL_SECONDS must be a whole number from ${MIN_CHAT_TOKEN_TTL_SECONDS} to ${MAX_CHAT_TOKEN_TTL_SECONDS}`,
    );
  }

  // The checks after problems.length only narrow the types for the compiler.
  if (problems.length > 0 || !provider || !apiKey || !apiSecret || ttl === null) {
    throw new MessagingConfigError(problems);
  }

  return {
    enabled: true,
    provider,
    stream: { apiKey, apiSecret: new Secret(apiSecret) },
    chatTokenTtlSeconds: ttl,
  };
}

/**
 * A key or secret, with surrounding whitespace removed. Quotes, inner spaces, line breaks or
 * non-ASCII characters mean it was pasted wrongly: Stream would reject every request, so the
 * server refuses to boot instead. Returns undefined after recording the problem.
 */
function readCredential(env: NodeJS.ProcessEnv, name: string, problems: string[]): string | undefined {
  const value = env[name]?.trim();
  if (!value) {
    problems.push(`${name} is required when MESSAGING_ENABLED=true`);
    return undefined;
  }
  if (!/^[!-~]+$/.test(value) || /["']/.test(value)) {
    problems.push(`${name} must not contain quotes, spaces, line breaks or non-ASCII characters`);
    return undefined;
  }
  return value;
}

function parseEnabledFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new MessagingConfigError(['MESSAGING_ENABLED must be "true" or "false"']);
}

/** Unset means the default. Returns null for anything that isn't a whole number in range. */
function parseTtl(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_CHAT_TOKEN_TTL_SECONDS;
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const seconds = Number(value);
  if (seconds < MIN_CHAT_TOKEN_TTL_SECONDS || seconds > MAX_CHAT_TOKEN_TTL_SECONDS) return null;
  return seconds;
}
