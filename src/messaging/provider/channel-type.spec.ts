/**
 * B8, no network: the rulebook for the "consnow_dm" channel type, how differences from it are
 * found, and how the provider creates or repairs the type at Stream (with a stand-in client).
 * The proof against the real Stream app is in channel-type.live.spec.ts.
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Secret } from '../messaging.config';
import {
  CHANNEL_TYPE_SETTINGS,
  CONSNOW_DM_TYPE_NAME,
  MEMBER_GRANTS,
  NO_ACCESS_ROLES,
  consnowDmDefinition,
  diffChannelType,
} from './channel-type';
import { ProviderError } from './messaging-provider';
import { StreamClientLike, StreamMessagingProvider } from './stream-messaging.provider';

/** What Stream would report for a type that is exactly right. */
const exact = () => ({ ...consnowDmDefinition(), name: CONSNOW_DM_TYPE_NAME, created_at: 'x', commands: [] as { name: string }[] });

describe('the consnow_dm rulebook', () => {
  test('members may only read, read members, send and mark read', () => {
    assert.deepEqual([...MEMBER_GRANTS].sort(), ['create-message', 'create-message-mark', 'read-channel', 'read-channel-members']);
    assert.deepEqual(consnowDmDefinition().grants.channel_member, [...MEMBER_GRANTS]);
  });

  test('every other role is listed with no permission at all', () => {
    const grants = consnowDmDefinition().grants;
    for (const role of NO_ACCESS_ROLES) assert.deepEqual(grants[role], [], role);
    for (const role of ['user', 'guest', 'anonymous', 'admin', 'moderator', 'channel_moderator']) assert.ok(role in grants, role);
  });

  test('nobody is ever granted create-channel, member changes, uploads or reactions', () => {
    const all = Object.values(consnowDmDefinition().grants).flat();
    for (const bad of ['create-channel', 'update-channel-members', 'update-channel', 'delete-channel', 'upload-attachment', 'create-attachment', 'create-reaction', 'remove-own-channel-membership', 'send-custom-event'])
      assert.ok(!all.includes(bad), bad);
  });

  test('features that Consnow does not offer are off, and the length limit is 2000', () => {
    for (const k of ['typing_events', 'connect_events', 'search', 'reactions', 'replies', 'mutes', 'uploads', 'url_enrichment', 'custom_events', 'push_notifications'] as const)
      assert.equal(CHANNEL_TYPE_SETTINGS[k], false, k);
    assert.equal(CHANNEL_TYPE_SETTINGS.read_events, true);
    assert.equal(CHANNEL_TYPE_SETTINGS.max_message_length, 2000);
    assert.deepEqual(consnowDmDefinition().commands, []);
  });
});

describe('finding differences from the rulebook', () => {
  test('a type that is exactly right has no differences', () => {
    assert.deepEqual(diffChannelType(exact()), []);
  });

  test('Stream\'s own default for a new type (user may create channels) is flagged', () => {
    const state: any = exact();
    state.grants.user = ['create-channel', 'read-channel-owner'];
    const diff = diffChannelType(state);
    assert.ok(diff.some((d) => d.includes('user') && d.includes('create-channel')), diff.join('\n'));
  });

  test('a missing member permission is flagged', () => {
    const state: any = exact();
    state.grants.channel_member = ['read-channel'];
    const diff = diffChannelType(state);
    assert.ok(diff.some((d) => d.includes('channel_member') && d.includes('create-message')), diff.join('\n'));
  });

  test('a role we did not know about that has permissions is flagged', () => {
    const state: any = exact();
    state.grants.brand_new_role = ['read-channel'];
    assert.ok(diffChannelType(state).some((d) => d.includes('brand_new_role')));
  });

  test('a feature switched on is flagged, for every feature', () => {
    for (const key of Object.keys(CHANNEL_TYPE_SETTINGS)) {
      const state: any = exact();
      const want = (CHANNEL_TYPE_SETTINGS as any)[key];
      state[key] = typeof want === 'boolean' ? !want : typeof want === 'number' ? want + 1 : 'other';
      assert.ok(diffChannelType(state).some((d) => d.includes(key)), key);
    }
  });

  test('a setting Stream did not report is flagged, not ignored', () => {
    const state: any = exact();
    delete state.uploads;
    assert.ok(diffChannelType(state).some((d) => d.includes('uploads')));
  });

  test('a slash command (Stream adds giphy to new types) is flagged', () => {
    const state: any = exact();
    state.commands = [{ name: 'giphy' }];
    assert.ok(diffChannelType(state).some((d) => d.includes('giphy')));
  });
});

/** Stand-in for Stream's client: knows one channel type, or none (then "get" answers 404). */
function typeClient(initial: any | null) {
  const calls: string[] = [];
  let stored = initial;
  const client = {
    async getChannelType() {
      calls.push('get');
      if (!stored) throw { status: 404 };
      return stored;
    },
    async createChannelType(data: any) {
      calls.push('create');
      stored = { ...data, commands: [{ name: 'giphy' }], grants: { user: ['create-channel'], ...data.grants } };
      return {};
    },
    async updateChannelType(_name: string, data: any) {
      calls.push('update');
      stored = { ...stored, ...data, commands: (data.commands ?? []).map((name: string) => ({ name })) };
      return {};
    },
  } as unknown as StreamClientLike;
  return { client, calls, state: () => stored };
}
const provider = (client: StreamClientLike) => new StreamMessagingProvider({ apiKey: 'k', apiSecret: new Secret('s'), client });

describe('the provider creating and repairing the channel type', () => {
  test('a missing type is created, and then reads back exactly as wanted', async () => {
    const { client, calls, state } = typeClient(null);
    assert.equal(await provider(client).ensureChannelType(), 'created');
    assert.ok(calls.includes('create'));
    // the stand-in adds Stream's default grants/commands: ensure must leave nothing of them
    assert.deepEqual(diffChannelType(state()), []);
  });

  test('a type that is exactly right is left alone (no write)', async () => {
    const { client, calls } = typeClient(exact());
    assert.equal(await provider(client).ensureChannelType(), 'unchanged');
    assert.deepEqual(calls, ['get']);
  });

  test('a type that drifted is repaired, and running it again changes nothing', async () => {
    const drifted: any = exact();
    drifted.grants.user = ['create-channel'];
    drifted.uploads = true;
    const { client, calls, state } = typeClient(drifted);
    const p = provider(client);
    assert.equal(await p.ensureChannelType(), 'updated');
    assert.deepEqual(diffChannelType(state()), []);
    calls.length = 0;
    assert.equal(await p.ensureChannelType(), 'unchanged');
    assert.ok(!calls.includes('update') && !calls.includes('create'));
  });

  test('check lists differences and never writes', async () => {
    const drifted: any = exact();
    drifted.grants.user = ['create-channel'];
    const { client, calls } = typeClient(drifted);
    const diff = await provider(client).checkChannelType();
    assert.ok(diff.length > 0);
    assert.deepEqual(calls, ['get']);
  });

  test('check on a missing type says so, and still writes nothing', async () => {
    const { client, calls } = typeClient(null);
    const diff = await provider(client).checkChannelType();
    assert.ok(diff.some((d) => d.includes(CONSNOW_DM_TYPE_NAME) && /missing|exist/i.test(d)), diff.join('\n'));
    assert.deepEqual(calls, ['get']);
  });

  test('a Stream failure becomes a provider error without the original text', async () => {
    const client = {
      getChannelType: async () => {
        throw { status: 503, message: 'secret SENTINEL' };
      },
    } as unknown as StreamClientLike;
    await assert.rejects(provider(client).ensureChannelType(), (e: any) => e instanceof ProviderError && e.kind === 'unavailable' && !String(e.message).includes('SENTINEL'));
  });
});
