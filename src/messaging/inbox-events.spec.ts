/**
 * B10, no database: reading a stored Stream webhook. The message shapes are copied from what the
 * real Stream development app returned on 12 Dec (ids, "regular"/"deleted" types, microsecond times).
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { InvalidEventError, parseInboxEvent } from './inbox-events';

const CONV = 'f042b0a6-25d2-48ca-b3f5-635deb8d119e';
const ALICE = 'ea3d7cc6-233f-4a5e-a5ad-4d7ed757dc6d';
const BOB = '0b1c2d3e-aaaa-4bbb-8ccc-1234567890ab';
const MSG = '847f7fd4-cc99-45cb-b7de-4702d100983b';
const T1 = '2026-12-12T11:47:33.681546Z';
const T2 = '2026-12-12T11:47:33.838384Z';
const T3 = '2026-12-12T11:47:34.143432Z';

const message = (over: Record<string, unknown> = {}) => ({
  id: MSG,
  type: 'regular',
  text: 'hello',
  created_at: T1,
  updated_at: T1,
  user: { id: ALICE },
  cid: `consnow_dm:${CONV}`,
  ...over,
});
const ev = (type: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type, created_at: T2, cid: `consnow_dm:${CONV}`, channel_id: CONV, channel_type: 'consnow_dm', ...extra });
const parse = (type: string, extra: Record<string, unknown>) => parseInboxEvent(type, ev(type, extra));

describe('reading message events', () => {
  test('message.new becomes a message with the exact microsecond times', () => {
    assert.deepEqual(parse('message.new', { message: message() }), {
      kind: 'message', conversationId: CONV, senderId: ALICE, providerMessageId: MSG, text: 'hello', createdAt: T1, updatedAt: T1,
    });
  });

  test('message.updated keeps the original created_at and the new updated_at', () => {
    assert.deepEqual(parse('message.updated', { message: message({ text: 'edited', updated_at: T2 }) }), {
      kind: 'message', conversationId: CONV, senderId: ALICE, providerMessageId: MSG, text: 'edited', createdAt: T1, updatedAt: T2,
    });
  });

  test('a message without updated_at uses created_at', () => {
    const m: any = message();
    delete m.updated_at;
    assert.equal((parseInboxEvent('message.new', ev('message.new', { message: m })) as any).updatedAt, T1);
  });

  test('message.deleted becomes a deletion with its own time (the text in the event is ignored)', () => {
    assert.deepEqual(parse('message.deleted', { message: message({ type: 'deleted', text: 'edited', deleted_at: T3, updated_at: T2 }) }), {
      kind: 'deleted', conversationId: CONV, senderId: ALICE, providerMessageId: MSG, createdAt: T1, deletedAt: T3,
    });
  });

  test('a deletion without deleted_at uses the time of the event', () => {
    const r: any = parse('message.deleted', { message: message({ type: 'deleted' }) });
    assert.equal(r.deletedAt, T2);
  });

  test('a message with an empty text is kept as empty text', () => {
    assert.equal((parse('message.new', { message: message({ text: '' }) }) as any).text, '');
  });

  test('upper-case user and channel ids are normalised to lower case', () => {
    const r: any = parseInboxEvent(
      'message.new',
      ev('message.new', { cid: `consnow_dm:${CONV.toUpperCase()}`, channel_id: CONV.toUpperCase(), message: message({ user: { id: ALICE.toUpperCase() } }) }),
    );
    assert.equal(r.conversationId, CONV);
    assert.equal(r.senderId, ALICE);
  });
});

describe('reading read events', () => {
  test('message.read gives the reader, the message and the time', () => {
    assert.deepEqual(parse('message.read', { user: { id: BOB }, last_read_message_id: MSG }), {
      kind: 'read', conversationId: CONV, userId: BOB, lastReadMessageId: MSG, at: T2,
    });
  });
  test('notification.mark_read is read the same way', () => {
    const r: any = parse('notification.mark_read', { user: { id: BOB }, last_read_message_id: MSG });
    assert.equal(r.kind, 'read');
    assert.equal(r.userId, BOB);
  });
  test('a read without a message id is allowed', () => {
    assert.equal((parse('message.read', { user: { id: BOB } }) as any).lastReadMessageId, null);
  });
});

describe('events that are not ours are skipped (null)', () => {
  const skipped: [string, string, Record<string, unknown>][] = [
    ['an event type we do not mirror', 'channel.updated', { message: message() }],
    ['another channel type', 'message.new', { cid: `messaging:${CONV}`, message: message() }],
    ['a channel id that is not a conversation id', 'message.new', { cid: 'consnow_dm:not-a-uuid', channel_id: 'not-a-uuid', message: message() }],
    ['a system message', 'message.new', { message: message({ type: 'system' }) }],
    ['an error message', 'message.new', { message: message({ type: 'error' }) }],
    ['a reply in a thread', 'message.new', { message: message({ parent_id: 'x' }) }],
    ['a sender that is not a Consnow user (consnow-system)', 'message.new', { message: message({ user: { id: 'consnow-system' } }) }],
    ['a read by a user that is not a Consnow user', 'message.read', { user: { id: 'consnow-system' } }],
  ];
  for (const [label, type, extra] of skipped) {
    test(`${label}`, () => assert.equal(parse(type, extra), null));
  }
});

describe('events that can never be understood throw InvalidEventError', () => {
  const bad: [string, string, string | Record<string, unknown>][] = [
    ['not JSON', 'message.new', 'nope'],
    ['JSON that is not an object', 'message.new', '[1,2]'],
    ['no message', 'message.new', {}],
    ['a message without an id', 'message.new', { message: message({ id: undefined }) }],
    ['an id that is too long', 'message.new', { message: message({ id: 'x'.repeat(129) }) }],
    ['text that is not text', 'message.new', { message: message({ text: 42 }) }],
    ['text missing', 'message.new', { message: message({ text: undefined }) }],
    ['a created_at that is not a time', 'message.new', { message: message({ created_at: 'yesterday' }) }],
    ['a time with an injected SQL fragment', 'message.new', { message: message({ created_at: "2026-01-01'; DROP TABLE x;--" }) }],
    ['a deletion without a sender', 'message.deleted', { message: message({ type: 'deleted', user: undefined }) }],
    ['a read without a user', 'message.read', {}],
    ['a read without a time', 'message.read', { user: { id: BOB }, created_at: undefined }],
    ['channel_id that disagrees with cid', 'message.new', { channel_id: BOB, message: message() }],
  ];
  for (const [label, type, extra] of bad) {
    test(label, () => {
      const payload = typeof extra === 'string' ? extra : ev(type, extra);
      assert.throws(() => parseInboxEvent(type, payload), InvalidEventError);
    });
  }
});
