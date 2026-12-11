/**
 * LIVE (B8, the security gate): what real users can and cannot do on the "consnow_dm" channel
 * type, tried against the real Stream development app ("consnow-dev").
 * Runs only when STREAM_LIVE_TESTS=consnow-dev and STREAM_API_KEY / STREAM_API_SECRET are set;
 * otherwise it is skipped and must be reported as "not run". Never aim it at production.
 * Run the setup first:  npm run chat:channel-type -- --apply
 *
 * Every attack is sent as plain HTTP with the attacker's own user token. That is all any Stream
 * SDK does underneath, so "every SDK call" is covered by trying every kind of request.
 * Cast: Alice and Bob are members of one channel. Carol is a stranger. Dave was a member of a
 * second channel (with Erin) and got removed. After each attack the test checks with the server
 * secret that nothing changed, because "an error came back" alone proves little.
 * Everything created here is deleted at the end.
 */
import { test, describe, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Secret } from '../messaging.config';
import { CONSNOW_DM_TYPE_NAME } from './channel-type';
import { StreamMessagingProvider } from './stream-messaging.provider';

const key = process.env.STREAM_API_KEY;
const secret = process.env.STREAM_API_SECRET;
const liveOn = process.env.STREAM_LIVE_TESTS === 'consnow-dev' && !!key && !!secret;
const skip = liveOn ? false : 'set STREAM_LIVE_TESTS=consnow-dev and the development keys';
const STREAM = 'https://chat.stream-io-api.com';
const TYPE = CONSNOW_DM_TYPE_NAME;

describe('consnow_dm against real Stream (consnow-dev)', { skip }, () => {
  const run = randomUUID().slice(0, 8);
  const ids = { alice: `b8-alice-${run}`, bob: `b8-bob-${run}`, carol: `b8-carol-${run}`, dave: `b8-dave-${run}`, erin: `b8-erin-${run}` };
  const chat = `b8-chat-${run}`; // Alice and Bob
  const chat2 = `b8-chat2-${run}`; // Dave and Erin, Dave removed later
  const tokens: Record<string, string> = {};
  let provider: StreamMessagingProvider;
  let aliceMessageId = '';
  const results: string[] = []; // a table printed at the end: what Stream answered to each attack

  before(async () => {
    provider = new StreamMessagingProvider({ apiKey: key!, apiSecret: new Secret(secret!) });
    for (const [name, id] of Object.entries(ids)) {
      await provider.upsertUser({ id, name: name[0].toUpperCase() + name.slice(1) });
      tokens[id] = (await provider.createUserToken(id, 600)).token;
    }
    await provider.ensureChannel({ channelId: chat, memberIds: [ids.alice, ids.bob], createdBy: 'consnow-system' });
    await provider.ensureChannel({ channelId: chat2, memberIds: [ids.dave, ids.erin], createdBy: 'consnow-system' });
  });
  after(async () => {
    console.log('\nWhat Stream answered to each attack:\n' + results.join('\n'));
    for (const c of [chat, chat2]) await provider.deleteChannel(c).catch(() => undefined);
    for (const u of Object.values(ids)) await provider.deleteUser(u).catch(() => undefined);
  });

  /** One request as a user, with that user's own token. Returns the HTTP status and body. */
  async function as(user: string, method: string, path: string, body?: unknown, query: Record<string, string> = {}) {
    const url = new URL(`${STREAM}${path}`);
    url.searchParams.set('api_key', key!);
    url.searchParams.set('user_id', user);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const res = await fetch(url, {
      method,
      headers: { authorization: tokens[user], 'stream-auth-type': 'jwt', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
  }
  /** The same, as the server with the secret (what is really stored). */
  async function truth(channelId: string) {
    const r = await (provider as any).client.channel(TYPE, channelId).query({ state: true, messages: { limit: 100 } });
    return {
      members: (r.members as any[]).map((m) => m.user_id).sort(),
      texts: (r.messages as any[]).map((m) => m.text),
      messageCount: (r.messages as any[]).length,
      name: r.channel.name as string | undefined,
      reactions: (r.messages as any[]).reduce((n, m) => n + Object.keys(m.reaction_counts ?? {}).length, 0),
      attachments: (r.messages as any[]).reduce((n, m) => n + (m.attachments?.length ?? 0), 0),
    };
  }
  const denied = (label: string, status: number) => {
    results.push(`  ${String(status).padEnd(4)} ${label}`);
    assert.ok(status >= 400 && status < 500, `${label}: expected a refusal, got HTTP ${status}`);
  };
  const allowed = (label: string, status: number) => {
    results.push(`  ${String(status).padEnd(4)} ${label}  (allowed)`);
    assert.ok(status >= 200 && status < 300, `${label}: expected success, got HTTP ${status}`);
  };
  const path = (id: string, tail = '') => `/channels/${TYPE}/${id}${tail}`;

  test('the channel type at Stream matches the rules exactly', async () => {
    assert.deepEqual(await provider.checkChannelType(), []);
  });

  test('a member can read, send, mark read and see the members', async () => {
    allowed('Alice reads her channel', (await as(ids.alice, 'POST', path(chat, '/query'), { state: true })).status);
    const sent = await as(ids.alice, 'POST', path(chat, '/message'), { message: { text: 'hello Bob' } });
    allowed('Alice sends a message', sent.status);
    aliceMessageId = sent.body.message.id;
    allowed('Bob sends a message', (await as(ids.bob, 'POST', path(chat, '/message'), { message: { text: 'hi Alice' } })).status);
    allowed('Bob marks the channel read', (await as(ids.bob, 'POST', path(chat, '/read'), {})).status);
    const read = await as(ids.bob, 'POST', path(chat, '/query'), { state: true });
    assert.deepEqual(read.body.members.map((m: any) => m.user_id).sort(), [ids.alice, ids.bob].sort());
    assert.deepEqual((await truth(chat)).texts, ['hello Bob', 'hi Alice']);
  });

  test('a member sees the channel in her list, and only hers', async () => {
    const list = await as(ids.alice, 'POST', '/channels', { filter_conditions: { type: TYPE, members: { $in: [ids.alice] } }, state: true });
    allowed('Alice lists her channels', list.status);
    assert.deepEqual(list.body.channels.map((c: any) => c.channel.id), [chat]);
  });

  test('a message over 2,000 characters is not stored (Stream answers with an error message)', async () => {
    const r = await as(ids.alice, 'POST', path(chat, '/message'), { message: { text: 'x'.repeat(2001) } });
    results.push(`  ${String(r.status).padEnd(4)} Alice sends 2,001 characters: message type "${r.body.message?.type}"`);
    assert.equal(r.body.message.type, 'error');
    assert.equal((await truth(chat)).messageCount, 2);
  });

  describe('Carol, a stranger with a valid token', () => {
    test('cannot read the channel, its members, a message, or find it by search', async () => {
      denied('Carol reads Alice and Bob\'s channel', (await as(ids.carol, 'POST', path(chat, '/query'), { state: true })).status);
      for (const who of [ids.carol, ids.alice]) {
        const list = await as(ids.carol, 'POST', '/channels', { filter_conditions: { type: TYPE, members: { $in: [who] } }, state: true });
        assert.deepEqual(list.body.channels ?? [], [], `Carol sees no channels of ${who}`);
        results.push(`  ${String(list.status).padEnd(4)} Carol lists the channels of ${who === ids.carol ? 'herself' : 'Alice'}: sees ${(list.body.channels ?? []).length}`);
      }
      denied('Carol reads one message', (await as(ids.carol, 'GET', `/messages/${aliceMessageId}`)).status);
      const members = await as(ids.carol, 'GET', '/members', undefined, { payload: JSON.stringify({ type: TYPE, id: chat, filter_conditions: {} }) });
      results.push(`  ${String(members.status).padEnd(4)} Carol queries the members`);
      assert.ok(members.status >= 400 || (members.body.members ?? []).length === 0, 'Carol must not see members');
      const search = await as(ids.carol, 'GET', '/search', undefined, { payload: JSON.stringify({ filter_conditions: { type: TYPE }, query: 'hello' }) });
      results.push(`  ${String(search.status).padEnd(4)} Carol searches for "hello"`);
      assert.ok(search.status >= 400 || (search.body.results ?? []).length === 0, 'Carol must not find messages');
    });

    test('cannot send, react, upload, or send events into the channel', async () => {
      denied('Carol sends a message', (await as(ids.carol, 'POST', path(chat, '/message'), { message: { text: 'I am here' } })).status);
      denied('Carol reacts to a message', (await as(ids.carol, 'POST', `/messages/${aliceMessageId}/reaction`, { reaction: { type: 'like' } })).status);
      denied('Carol types an event', (await as(ids.carol, 'POST', path(chat, '/event'), { event: { type: 'typing.start' } })).status);
      denied('Carol marks it read', (await as(ids.carol, 'POST', path(chat, '/read'), {})).status);
      denied('Carol uploads an image', (await as(ids.carol, 'POST', path(chat, '/image'), { url: 'x' })).status);
      const t = await truth(chat);
      assert.deepEqual(t.texts, ['hello Bob', 'hi Alice']);
      assert.equal(t.reactions, 0);
    });

    test('cannot add herself, change, truncate or delete the channel', async () => {
      denied('Carol adds herself', (await as(ids.carol, 'POST', path(chat), { add_members: [ids.carol] })).status);
      denied('Carol removes Alice', (await as(ids.carol, 'POST', path(chat), { remove_members: [ids.alice] })).status);
      denied('Carol renames the channel', (await as(ids.carol, 'POST', path(chat), { data: { name: 'owned' } })).status);
      denied('Carol truncates the channel', (await as(ids.carol, 'POST', path(chat, '/truncate'), {})).status);
      denied('Carol deletes the channel', (await as(ids.carol, 'DELETE', path(chat))).status);
      denied('Carol mutes the channel', (await as(ids.carol, 'POST', '/moderation/mute/channel', { channel_cids: [`${TYPE}:${chat}`] })).status);
      const t = await truth(chat);
      assert.deepEqual(t.members, [ids.alice, ids.bob].sort());
      assert.notEqual(t.name, 'owned');
      assert.equal(t.messageCount, 2);
    });

    test('cannot create a channel of her own, with an id or without', async () => {
      const mine = `b8-carol-made-${run}`;
      denied('Carol creates a channel with an id', (await as(ids.carol, 'POST', path(mine, '/query'), { data: { members: [ids.carol, ids.alice] }, state: true })).status);
      denied('Carol creates one without an id', (await as(ids.carol, 'POST', `/channels/${TYPE}/query`, { data: { members: [ids.carol, ids.bob] }, state: true })).status);
      const list = await (provider as any).client.queryChannels({ type: TYPE, members: { $in: [ids.carol] } });
      assert.equal(list.length, 0, 'no channel with Carol in it exists');
      await provider.deleteChannel(mine);
    });
  });

  describe('pretending to be someone else, or nobody', () => {
    const raw = (query: Record<string, string>, headers: Record<string, string>, body: unknown = { state: true }) =>
      fetch(`${STREAM}${path(chat, '/query')}?${new URLSearchParams({ api_key: key!, ...query })}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }).then((r) => r.status);

    test('Carol\'s token cannot be used as Alice', async () => {
      denied('Carol\'s token with user_id=Alice', await raw({ user_id: ids.alice }, { authorization: tokens[ids.carol], 'stream-auth-type': 'jwt' }));
    });
    test('a broken token, no token, and a guest or anonymous login all get nothing', async () => {
      denied('a damaged token', await raw({ user_id: ids.alice }, { authorization: tokens[ids.alice].slice(0, -3) + 'abc', 'stream-auth-type': 'jwt' }));
      denied('no token at all', await raw({ user_id: ids.alice }, {}));
      denied('anonymous login', await raw({}, { authorization: 'x', 'stream-auth-type': 'anonymous' }));
      const guest = await fetch(`${STREAM}/guest?api_key=${key}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user: { id: `b8-guest-${run}` } }) });
      results.push(`  ${String(guest.status).padEnd(4)} a guest user is created`);
      if (guest.ok) {
        const g: any = await guest.json();
        const r = await fetch(`${STREAM}${path(chat, '/query')}?api_key=${key}&user_id=${g.user.id}`, {
          method: 'POST',
          headers: { authorization: g.access_token, 'stream-auth-type': 'jwt', 'content-type': 'application/json' },
          body: JSON.stringify({ state: true }),
        });
        denied('the guest reads the channel', r.status);
        await provider.deleteUser(g.user.id);
      }
    });
    test('Alice cannot send a message in Bob\'s name', async () => {
      const r = await as(ids.alice, 'POST', path(chat, '/message'), { message: { text: 'forged', user_id: ids.bob, user: { id: ids.bob } } });
      results.push(`  ${String(r.status).padEnd(4)} Alice sends a message "from" Bob`);
      // Stream accepts the message but ignores the claimed sender: it belongs to Alice.
      const stored = await (provider as any).client.channel(TYPE, chat).query({ messages: { limit: 100 } });
      const msg = stored.messages.find((m: any) => m.text === 'forged');
      assert.ok(msg, 'the message arrived');
      assert.equal(msg.user.id, ids.alice, 'a message Alice sends belongs to Alice, whatever she claims');
      await (provider as any).client.deleteMessage(msg.id, true); // keep the later counts clean
    });
  });

  describe('Alice, a real member, going beyond her rights', () => {
    test('cannot add anyone, remove Bob, leave, rename, truncate or delete', async () => {
      denied('Alice adds Carol', (await as(ids.alice, 'POST', path(chat), { add_members: [ids.carol] })).status);
      denied('Alice removes Bob', (await as(ids.alice, 'POST', path(chat), { remove_members: [ids.bob] })).status);
      denied('Alice leaves the channel', (await as(ids.alice, 'POST', path(chat), { remove_members: [ids.alice] })).status);
      denied('Alice renames the channel', (await as(ids.alice, 'POST', path(chat), { data: { name: 'mine' } })).status);
      denied('Alice truncates the channel', (await as(ids.alice, 'POST', path(chat, '/truncate'), {})).status);
      denied('Alice deletes the channel', (await as(ids.alice, 'DELETE', path(chat))).status);
      denied('Alice mutes the channel', (await as(ids.alice, 'POST', '/moderation/mute/channel', { channel_cids: [`${TYPE}:${chat}`] })).status);
      const t = await truth(chat);
      assert.deepEqual(t.members, [ids.alice, ids.bob].sort());
      assert.notEqual(t.name, 'mine');
    });

    test('cannot create another channel, even with Bob in it', async () => {
      const other = `b8-alice-made-${run}`;
      denied('Alice creates a channel with an id', (await as(ids.alice, 'POST', path(other, '/query'), { data: { members: [ids.alice, ids.carol] }, state: true })).status);
      denied('Alice creates one without an id', (await as(ids.alice, 'POST', `/channels/${TYPE}/query`, { data: { members: [ids.alice, ids.carol] }, state: true })).status);
      const list = await (provider as any).client.queryChannels({ type: TYPE, members: { $in: [ids.carol] } });
      assert.equal(list.length, 0);
      await provider.deleteChannel(other);
    });

    test('cannot use features Consnow does not offer: reactions, files, links, replies, events', async () => {
      denied('Alice reacts', (await as(ids.alice, 'POST', `/messages/${aliceMessageId}/reaction`, { reaction: { type: 'like' } })).status);
      denied('Alice uploads an image', (await as(ids.alice, 'POST', path(chat, '/image'), { url: 'x' })).status);
      denied('Alice uploads a file', (await as(ids.alice, 'POST', path(chat, '/file'), { url: 'x' })).status);
      denied('Alice types an event', (await as(ids.alice, 'POST', path(chat, '/event'), { event: { type: 'typing.start' } })).status);
      denied('Alice replies in a thread', (await as(ids.alice, 'POST', path(chat, '/message'), { message: { text: 'reply', parent_id: aliceMessageId } })).status);
      const withFile = await as(ids.alice, 'POST', path(chat, '/message'), {
        message: { text: 'look', attachments: [{ type: 'image', image_url: 'https://example.com/x.png' }] },
      });
      denied('Alice sends a message with an attachment', withFile.status);
      const t = await truth(chat);
      assert.equal(t.reactions, 0);
      assert.equal(t.attachments, 0);
      assert.equal(t.messageCount, 2);
    });

    test('a message with a link is refused (the add-links permission is not granted)', async () => {
      // A product decision, see 08_DECISIONS_LOG: links stay blocked until we choose to allow them.
      denied('Alice sends a link', (await as(ids.alice, 'POST', path(chat, '/message'), { message: { text: 'see https://example.com/' } })).status);
      assert.equal((await truth(chat)).messageCount, 2);
    });

    test('cannot edit or delete a message after sending it', async () => {
      denied('Alice edits her message', (await as(ids.alice, 'POST', `/messages/${aliceMessageId}`, { message: { id: aliceMessageId, text: 'changed' } })).status);
      denied('Alice deletes her message', (await as(ids.alice, 'DELETE', `/messages/${aliceMessageId}`)).status);
      assert.ok((await truth(chat)).texts.includes('hello Bob'));
    });
  });

  describe('a removed member (Dave), history and returning', () => {
    test('can read and send while a member', async () => {
      allowed('Erin sends', (await as(ids.erin, 'POST', path(chat2, '/message'), { message: { text: 'before the split' } })).status);
      allowed('Dave reads', (await as(ids.dave, 'POST', path(chat2, '/query'), { state: true })).status);
    });

    test('loses read, send and listing access when removed', async () => {
      await provider.removeMembers(chat2, [ids.dave]);
      denied('removed Dave reads', (await as(ids.dave, 'POST', path(chat2, '/query'), { state: true })).status);
      denied('removed Dave sends', (await as(ids.dave, 'POST', path(chat2, '/message'), { message: { text: 'still here?' } })).status);
      denied('removed Dave reads one message', (await as(ids.dave, 'GET', `/messages/${(await truth(chat2)).messageCount ? await firstMessageId(chat2) : 'x'}`)).status);
      const list = await as(ids.dave, 'POST', '/channels', { filter_conditions: { type: TYPE, members: { $in: [ids.dave] } }, state: true });
      results.push(`  ${String(list.status).padEnd(4)} removed Dave lists his channels: sees ${(list.body.channels ?? []).length}`);
      assert.deepEqual(list.body.channels ?? [], []);
      assert.deepEqual((await truth(chat2)).texts, ['before the split']);
    });

    test('gets access and the earlier history back when re-added', async () => {
      await provider.addMembers(chat2, [ids.dave]);
      const r = await as(ids.dave, 'POST', path(chat2, '/query'), { state: true });
      allowed('re-added Dave reads', r.status);
      assert.deepEqual(r.body.messages.map((m: any) => m.text), ['before the split']);
      allowed('re-added Dave sends', (await as(ids.dave, 'POST', path(chat2, '/message'), { message: { text: 'back' } })).status);
    });
  });

  async function firstMessageId(channelId: string): Promise<string> {
    const r = await (provider as any).client.channel(TYPE, channelId).query({ messages: { limit: 1 } });
    return r.messages[0].id as string;
  }

  test('running the setup again changes nothing and the type still matches', async () => {
    assert.equal(await provider.ensureChannelType(), 'unchanged');
    assert.deepEqual(await provider.checkChannelType(), []);
  });
});
