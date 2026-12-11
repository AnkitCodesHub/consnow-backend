/**
 * The Stream "channel type" that every Consnow chat uses: "consnow_dm".
 *
 * A channel type is Stream's rulebook for a kind of chat: which features exist and which
 * actions each role may do. This file is that rulebook, written down once. Nothing here talks
 * to Stream; the provider applies it (ensureChannelType) and the setup script runs it.
 *
 * The idea is "nothing unless we say so":
 *  - Only a MEMBER of a channel can read it and send into it.
 *  - Nobody who is not a member can do anything, and nobody can create channels or change who
 *    is a member. Only our backend does that, with the secret, and the backend follows the
 *    friendship rules (see MembershipSyncService).
 *  - Features Consnow does not offer (files, reactions, link previews, Stream's own push, typing
 *    and online dots) are switched off, so they cannot be used to carry data or leak status.
 */

export const CONSNOW_DM_TYPE_NAME = 'consnow_dm';

/** Longest message, in characters. (The default in use since the plan, see the spec.) */
export const MAX_MESSAGE_LENGTH = 2000;

/** What a member of a channel may do. Anything not listed here is refused. */
export const MEMBER_GRANTS: readonly string[] = ['read-channel', 'read-channel-members', 'create-message', 'create-message-mark'];

/**
 * Every other role gets an empty list. Listed one by one on purpose: Stream starts a new type
 * with generous defaults (the "user" role may create channels), and a role that is not named
 * here would keep them.
 */
export const NO_ACCESS_ROLES: readonly string[] = [
  'admin',
  'channel_moderator',
  'global_admin',
  'global_moderator',
  'global_read_only',
  'guest',
  'anonymous',
  'moderator',
  'user',
];

/** The simple on/off and number settings of the type. */
export const CHANNEL_TYPE_SETTINGS = {
  typing_events: false, // "is typing..." would show live activity
  read_events: true, // read receipts and unread counts are part of chat
  connect_events: false, // online / offline events would leak presence
  search: false,
  reactions: false,
  replies: false,
  quotes: false,
  mutes: false,
  uploads: false, // no files or images
  url_enrichment: false, // no link previews: Stream would fetch the URL
  custom_events: false,
  push_notifications: false, // the backend sends pushes (decision D6), Stream's stays off
  polls: false,
  delivery_events: false,
  shared_locations: false,
  max_message_length: MAX_MESSAGE_LENGTH,
  message_retention: 'infinite',
  automod: 'disabled',
} as const;

/** The full definition, in the shape Stream's create/update calls take. */
export function consnowDmDefinition() {
  const grants: Record<string, string[]> = { channel_member: [...MEMBER_GRANTS] };
  for (const role of NO_ACCESS_ROLES) grants[role] = [];
  return { ...CHANNEL_TYPE_SETTINGS, commands: [] as string[], grants };
}

/** What Stream reports for a channel type (only the parts we look at). */
export type ChannelTypeState = Record<string, unknown> & {
  grants?: Record<string, string[]>;
  commands?: { name?: string }[];
};

/**
 * Compares Stream's state with the definition and lists every difference in plain words.
 * An empty list means the type is exactly as wanted. Used by the setup script and by tests.
 */
export function diffChannelType(actual: ChannelTypeState): string[] {
  const wanted = consnowDmDefinition();
  const differences: string[] = [];

  // Simple settings: every one must be reported by Stream, and be exactly as wanted.
  for (const [key, want] of Object.entries(CHANNEL_TYPE_SETTINGS)) {
    const has = actual[key];
    if (has !== want) differences.push(`${key}: expected ${JSON.stringify(want)}, Stream has ${has === undefined ? 'nothing' : JSON.stringify(has)}`);
  }

  // Slash commands: none (Stream adds /giphy to new types).
  for (const command of actual.commands ?? []) differences.push(`command "${command.name ?? '?'}" is switched on, expected none`);

  // Permissions: compare role by role, including roles we have never heard of.
  const have = actual.grants ?? {};
  for (const role of new Set([...Object.keys(wanted.grants), ...Object.keys(have)])) {
    const want = new Set(wanted.grants[role] ?? []);
    const got = new Set(have[role] ?? []);
    for (const permission of got) if (!want.has(permission)) differences.push(`grants.${role}: has "${permission}", expected it not to`);
    for (const permission of want) if (!got.has(permission)) differences.push(`grants.${role}: is missing "${permission}"`);
  }
  return differences;
}
