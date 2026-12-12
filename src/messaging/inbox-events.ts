/**
 * Turns a stored Stream webhook into a plain instruction for the mirror (RED stub).
 */
export type MirrorEvent =
  | { kind: 'message'; conversationId: string; senderId: string; providerMessageId: string; text: string; createdAt: string; updatedAt: string }
  | { kind: 'deleted'; conversationId: string; senderId: string; providerMessageId: string; createdAt: string; deletedAt: string }
  | { kind: 'read'; conversationId: string; userId: string; lastReadMessageId: string | null; at: string };

/** The event cannot be understood and never will be: retrying is pointless. */
export class InvalidEventError extends Error {
  constructor(readonly reason: string) {
    super(`Invalid chat event (${reason})`);
    this.name = 'InvalidEventError';
  }
}

/** Only conversations of our own channel type are mirrored. */
const CHANNEL_TYPE_PREFIX = 'consnow_dm:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A time as Stream writes it, microseconds included. Kept as text so no precision is lost. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const MAX_ID_LENGTH = 128;

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === 'object' && value !== null && !Array.isArray(value);

function invalid(reason: string): never {
  throw new InvalidEventError(reason);
}

function time(value: unknown, what: string): string {
  if (typeof value !== 'string' || !ISO_TIME.test(value) || Number.isNaN(Date.parse(value))) invalid(`${what} is not a time`);
  return value;
}

/** The conversation id from "cid" (and "channel_id", which must agree). Null when it is not one of ours. */
function conversationOf(event: Obj): string | null {
  const cid = event.cid;
  if (typeof cid !== 'string' || !cid.startsWith(CHANNEL_TYPE_PREFIX)) return null;
  const id = cid.slice(CHANNEL_TYPE_PREFIX.length);
  if (!UUID.test(id)) return null;
  if (event.channel_id !== undefined && (typeof event.channel_id !== 'string' || event.channel_id.toLowerCase() !== id.toLowerCase())) {
    invalid('channel_id does not match cid');
  }
  return id.toLowerCase();
}

/** A Consnow user id (a UUID), or null for anyone else, such as the system user. */
function consnowUser(user: unknown): string | null {
  const id = isObject(user) ? user.id : undefined;
  return typeof id === 'string' && UUID.test(id) ? id.toLowerCase() : null;
}

/** Returns the instruction, or null when the event is not about our chats (it is then skipped). */
export function parseInboxEvent(type: string, payload: string): MirrorEvent | null {
  let event: unknown;
  try {
    event = JSON.parse(payload);
  } catch {
    return invalid('not JSON');
  }
  if (!isObject(event)) return invalid('not an object');

  switch (type) {
    case 'message.new':
    case 'message.updated':
    case 'message.deleted':
      return parseMessageEvent(type, event);
    case 'message.read':
    case 'notification.mark_read':
      return parseReadEvent(event);
    default:
      return null;
  }
}

function parseMessageEvent(type: string, event: Obj): MirrorEvent | null {
  const message = event.message;
  if (!isObject(message)) return invalid('no message');
  const conversationId = conversationOf(event);
  if (!conversationId) return null;

  const id = message.id;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LENGTH) return invalid('bad message id');
  const deleting = type === 'message.deleted';

  // Only plain messages are mirrored. Replies, system and error messages are not part of Consnow chat.
  if (!deleting && message.type !== 'regular') return null;
  if (message.parent_id !== undefined && message.parent_id !== null && message.parent_id !== '') return null;

  const senderId = consnowUser(message.user);
  if (!senderId) return isObject(message.user) && typeof message.user.id === 'string' ? null : invalid('no sender');
  const createdAt = time(message.created_at, 'created_at');

  if (deleting) {
    const deletedAt = message.deleted_at === undefined || message.deleted_at === null ? event.created_at : message.deleted_at;
    return { kind: 'deleted', conversationId, senderId, providerMessageId: id, createdAt, deletedAt: time(deletedAt, 'deleted_at') };
  }
  if (typeof message.text !== 'string') return invalid('text is not text');
  const updatedAt = message.updated_at === undefined || message.updated_at === null ? createdAt : time(message.updated_at, 'updated_at');
  return { kind: 'message', conversationId, senderId, providerMessageId: id, text: message.text, createdAt, updatedAt };
}

function parseReadEvent(event: Obj): MirrorEvent | null {
  const conversationId = conversationOf(event);
  if (!conversationId) return null;
  if (!isObject(event.user) || typeof event.user.id !== 'string') return invalid('no user');
  const userId = consnowUser(event.user);
  if (!userId) return null;
  const last = event.last_read_message_id;
  if (last !== undefined && last !== null && (typeof last !== 'string' || last.length === 0 || last.length > MAX_ID_LENGTH)) return invalid('bad last_read_message_id');
  return { kind: 'read', conversationId, userId, lastReadMessageId: typeof last === 'string' ? last : null, at: time(event.created_at, 'created_at') };
}
