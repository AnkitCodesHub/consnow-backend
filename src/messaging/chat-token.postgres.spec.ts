/**
 * B5: POST /chat/token over real HTTP. Real PostgreSQL, real JWT login code, the real
 * controller, guards and token service. The only fake is the chat provider (FakeMessagingProvider),
 * so provider trouble can be simulated. Skipped unless TEST_DATABASE_URL is set.
 */
import 'reflect-metadata';
import '../db-tests/test-jwt-secret';
import { test, describe, before, after, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { JwtService } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuthModule } from '../auth/auth.module';
import { AuthService } from '../auth/auth.service';
import { createTestDatabase, skipWithoutDatabase as skip } from '../db-tests/test-db';
import { databaseOptions } from '../database.config';
import { User } from '../entities/user.entity';
import { ChatController } from './chat.controller';
import { ChatRateLimitGuard } from './chat-rate-limit.guard';
import { ChatTokenService } from './chat-token.service';
import { CHAT_ENTITIES } from './entities';
import { ChatProviderUser } from './entities/chat-provider-user.entity';
import { MessagingConfig, Secret } from './messaging.config';
import { MESSAGING_CONFIG } from './messaging.module';
import { FakeMessagingProvider } from './provider/fake-messaging.provider';
import { MESSAGING_PROVIDER } from './provider/messaging-provider';
import { UserRateLimiter } from './user-rate-limiter';

const API_KEY = 'test-api-key-public';
const API_SECRET = 'test-secret-must-never-leak';
const TTL = 3600;

describe('POST /chat/token (real HTTP, real PostgreSQL, fake chat provider)', { skip }, () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let ds: DataSource;
  let app: NestExpressApplication;
  let base: string;
  let provider: FakeMessagingProvider;
  let auth: AuthService;
  let jwt: JwtService;
  let seq = 0;

  before(async () => {
    db = await createTestDatabase();
    ds = db.ds;
    await ds.runMigrations();
  });

  after(async () => {
    await app?.close();
    await db?.drop();
  });

  // A fresh app, provider and rate limiter for every test, so counts never leak between tests.
  beforeEach(async () => {
    await app?.close();
    provider = new FakeMessagingProvider();
    const config: MessagingConfig = {
      enabled: true,
      provider: 'stream',
      stream: { apiKey: API_KEY, apiSecret: new Secret(API_SECRET) },
      chatTokenTtlSeconds: TTL,
    };
    const dbUrl = (ds.options as { url: string }).url;
    @Module({
      imports: [
        TypeOrmModule.forRoot({ ...databaseOptions(), url: dbUrl, entities: [User, ...CHAT_ENTITIES], migrationsRun: false } as never),
        TypeOrmModule.forFeature([ChatProviderUser]),
        AuthModule,
      ],
      controllers: [ChatController],
      providers: [
        ChatTokenService,
        ChatRateLimitGuard,
        UserRateLimiter,
        { provide: MESSAGING_CONFIG, useValue: config },
        { provide: MESSAGING_PROVIDER, useValue: provider },
      ],
    })
    class TestAppModule {}
    app = await NestFactory.create<NestExpressApplication>(TestAppModule, { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
    auth = app.get(AuthService);
    jwt = app.get(JwtService);
  });

  async function register(name = 'Person'): Promise<{ user: User; jwt: string }> {
    seq += 1;
    const result = await auth.register({ name, email: `b5-${seq}-${Date.now()}@test.local`, password: 'password123' });
    const user = await ds.getRepository(User).findOneByOrFail({ id: result.user.id });
    return { user, jwt: result.token };
  }

  const post = (token: string | undefined, path = '/chat/token', body?: unknown) =>
    fetch(base + path, {
      method: 'POST',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  /** Reads the claims of a token made by the fake provider. */
  const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  const providerUserRows = (userId: string) => ds.getRepository(ChatProviderUser).findBy({ userId });

  // ── The happy path ──────────────────────────────────────────────────────

  test('a signed-in user gets a token for their own chat user, with the exact fields', async () => {
    const alice = await register('Alice');
    const res = await post(alice.jwt);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ['apiKey', 'expiresAt', 'provider', 'token', 'userId']);
    assert.equal(body.provider, 'stream');
    assert.equal(body.apiKey, API_KEY);
    assert.equal(body.userId, alice.user.id);
    assert.equal(claims(body.token).user_id, alice.user.id);
    const secondsLeft = (Date.parse(body.expiresAt) - Date.now()) / 1000;
    assert.ok(secondsLeft > TTL - 5 && secondsLeft <= TTL, `expiresAt is ${secondsLeft}s away`);
    assert.equal(claims(body.token).exp, Math.floor(Date.parse(body.expiresAt) / 1000), 'expiresAt matches the token');
  });

  test('the response is marked do-not-cache and never contains the secret', async () => {
    const alice = await register();
    const res = await post(alice.jwt);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    assert.ok(!JSON.stringify(await res.json()).includes(API_SECRET));
  });

  test('the first call creates the chat user lazily, once; later calls do not add rows', async () => {
    const alice = await register('Alice');
    assert.equal(provider.userCount(), 0);
    assert.equal((await providerUserRows(alice.user.id)).length, 0);
    await post(alice.jwt);
    assert.equal(provider.userName(alice.user.id), 'Alice');
    const rows = await providerUserRows(alice.user.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider, 'stream');
    assert.equal(rows[0].providerUserId, alice.user.id);
    await post(alice.jwt);
    await post(alice.jwt);
    assert.equal((await providerUserRows(alice.user.id)).length, 1);
    assert.equal(provider.userCount(), 1);
  });

  test('a changed name reaches the chat service on the next call', async () => {
    const alice = await register('Alice');
    await post(alice.jwt);
    await ds.getRepository(User).update({ id: alice.user.id }, { name: 'Alice Renamed' });
    await post(alice.jwt);
    assert.equal(provider.userName(alice.user.id), 'Alice Renamed');
  });

  test('emoji, right-to-left and 100-character names pass through; a blank name gets a placeholder', async () => {
    for (const name of ['Zoë 🙂👩‍👩‍👧', 'مرحبا بالعالم', 'x'.repeat(100), '   ']) {
      const u = await register('temp');
      await ds.getRepository(User).update({ id: u.user.id }, { name });
      const res = await post(u.jwt);
      assert.equal(res.status, 201, `name ${JSON.stringify(name).slice(0, 20)}`);
      assert.ok(provider.userName(u.user.id)!.trim().length > 0);
    }
  });

  // ── Who is allowed ──────────────────────────────────────────────────────

  test('no token, garbage, a token signed with another secret, and an expired token all give 401 and touch nothing', async () => {
    const alice = await register();
    const forged = new JwtService({ secret: 'some-other-secret' }).sign({ sub: alice.user.id, email: alice.user.email });
    const expired = jwt.sign({ sub: alice.user.id, email: alice.user.email }, { expiresIn: '-10s' });
    for (const token of [undefined, 'garbage', 'a.b.c', forged, expired]) {
      const res = await post(token);
      assert.equal(res.status, 401, `token ${String(token).slice(0, 12)}`);
    }
    assert.equal(provider.userCount(), 0);
    assert.equal((await providerUserRows(alice.user.id)).length, 0);
  });

  test('Eve cannot get a token for someone else: body and query ids are ignored or refused', async () => {
    const alice = await register('Alice');
    const eve = await register('Eve');
    const attempts: Array<[string, unknown]> = [
      ['/chat/token', { userId: alice.user.id }],
      ['/chat/token', { user_id: alice.user.id, id: alice.user.id }],
      [`/chat/token?userId=${alice.user.id}`, undefined],
      [`/chat/token/${alice.user.id}`, undefined],
    ];
    for (const [path, body] of attempts) {
      const res = await post(eve.jwt, path, body);
      if (path.startsWith('/chat/token/')) {
        assert.equal(res.status, 404, path);
      } else if (res.status === 201) {
        assert.equal(claims((await res.json()).token).user_id, eve.user.id, path);
      } else {
        assert.equal(res.status, 400, `${path} gave ${res.status}`);
      }
    }
    assert.equal(provider.userName(alice.user.id), undefined, 'Alice was never created at the provider');
  });

  test('a user deleted after login cannot use their old JWT, and no chat user is made for them', async () => {
    const alice = await register();
    await ds.getRepository(User).delete({ id: alice.user.id });
    const res = await post(alice.jwt);
    assert.equal(res.status, 401);
    assert.equal(provider.userCount(), 0);
  });

  test('GET and other methods are not offered', async () => {
    const alice = await register();
    const res = await fetch(`${base}/chat/token`, { headers: { authorization: `Bearer ${alice.jwt}` } });
    assert.equal(res.status, 404);
  });

  // ── Rate limit: 20 per minute per user ──────────────────────────────────

  test('the 21st request in a minute is refused with 429; another user is not affected', async () => {
    const alice = await register();
    const bob = await register();
    for (let i = 1; i <= 20; i++) assert.equal((await post(alice.jwt)).status, 201, `request ${i}`);
    const refused = await post(alice.jwt);
    assert.equal(refused.status, 429);
    assert.ok(!(await refused.text()).includes(API_SECRET));
    assert.equal((await post(bob.jwt)).status, 201);
  });

  test('requests refused as 401 do not use up anyone\'s allowance', async () => {
    const alice = await register();
    for (let i = 0; i < 30; i++) await post('garbage');
    assert.equal((await post(alice.jwt)).status, 201);
  });

  test('two users on the same address each get their own 20', async () => {
    const [a, b] = [await register(), await register()];
    for (let i = 0; i < 20; i++) await post(a.jwt);
    for (let i = 0; i < 20; i++) assert.equal((await post(b.jwt)).status, 201);
  });

  // ── Timing ──────────────────────────────────────────────────────────────

  test('10 parallel first calls all succeed and leave exactly one row', async () => {
    const alice = await register('Alice');
    const results = await Promise.all(Array.from({ length: 10 }, () => post(alice.jwt)));
    assert.deepEqual(results.map((r) => r.status), Array(10).fill(201));
    assert.equal((await providerUserRows(alice.user.id)).length, 1);
    assert.equal(provider.userCount(), 1);
  });

  // ── Provider trouble ────────────────────────────────────────────────────

  for (const kind of ['timeout', 'unavailable', 'rate_limited'] as const) {
    test(`provider ${kind}: 503 with a generic message, nothing recorded, and it works again afterwards`, async () => {
      const alice = await register();
      provider.failNext(kind);
      const res = await post(alice.jwt);
      assert.equal(res.status, 503);
      const text = await res.text();
      assert.ok(!text.includes(API_SECRET) && !/token/i.test(text.replace('"message"', '')), text);
      assert.equal((await providerUserRows(alice.user.id)).length, 0, 'no row for a user that was never created');
      assert.equal((await post(alice.jwt)).status, 201);
    });
  }

  test('provider fails on the token step (user already created): still 503, and the retry works', async () => {
    const alice = await register();
    // upsertUser succeeds, createUserToken fails
    const original = provider.upsertUser.bind(provider);
    let calls = 0;
    provider.upsertUser = async (u) => { await original(u); calls++; if (calls === 1) provider.failNext('unavailable'); };
    assert.equal((await post(alice.jwt)).status, 503);
    assert.equal((await post(alice.jwt)).status, 201);
  });

  test('provider rejects the request (a bug on our side): 500 with a generic message', async () => {
    const alice = await register();
    provider.failNext('rejected');
    const res = await post(alice.jwt);
    assert.equal(res.status, 500);
    assert.ok(!(await res.text()).includes(API_SECRET));
  });

  test('a slow provider does not break the answer', async () => {
    const alice = await register();
    provider.setDelay(300);
    const started = Date.now();
    assert.equal((await post(alice.jwt)).status, 201);
    assert.ok(Date.now() - started >= 300);
  });

  // ── Bad input ───────────────────────────────────────────────────────────

  test('an oversized or malformed body is refused or ignored, never a 500 and never a token for someone else', async () => {
    const alice = await register();
    const big = await post(alice.jwt, '/chat/token', { padding: 'x'.repeat(5 * 1024 * 1024) });
    assert.ok([400, 413].includes(big.status), `big body gave ${big.status}`);
    const bad = await fetch(`${base}/chat/token`, {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.jwt}`, 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(bad.status, 400);
  });
});
