/** B9, no network and no database: checking the signature of a webhook. */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { MAX_UNPACKED_BYTES, isValidSignature, unpackBody } from './webhook-signature';
import { sdkAcceptsWebhookSignature } from './provider/stream-messaging.provider';

const SECRET = 'a-test-secret-never-real';
const sign = (body: Buffer | string, secret = SECRET) => createHmac('sha256', secret).update(body).digest('hex');
const BODY = Buffer.from(JSON.stringify({ type: 'message.new', message: { text: 'héllo ✓' } }));

describe('webhook signature', () => {
  test('the correct signature is accepted', () => {
    assert.equal(isValidSignature(BODY, sign(BODY), SECRET), true);
  });

  test('it agrees with the real Stream library, in both directions', () => {
    const good = sign(BODY);
    const bad = sign(BODY, 'another-secret');
    assert.equal(sdkAcceptsWebhookSignature(BODY, good, SECRET), isValidSignature(BODY, good, SECRET));
    assert.equal(sdkAcceptsWebhookSignature(BODY, bad, SECRET), isValidSignature(BODY, bad, SECRET));
    assert.equal(sdkAcceptsWebhookSignature(BODY, good, SECRET), true);
    assert.equal(sdkAcceptsWebhookSignature(BODY, bad, SECRET), false);
  });

  const wrong: [string, unknown][] = [
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['a number', 12345],
    ['a list of signatures', [sign(BODY), sign(BODY)]],
    ['not hex', 'z'.repeat(64)],
    ['too short', sign(BODY).slice(0, 62)],
    ['too long', sign(BODY) + '00'],
    ['signed with another secret', sign(BODY, 'another-secret')],
    ['the signature of another body', sign('{"type":"message.new"}')],
    ['with spaces around it', ` ${sign(BODY)} `],
  ];
  for (const [label, value] of wrong) {
    test(`refused: ${label}`, () => {
      assert.equal(isValidSignature(BODY, value, SECRET), false);
    });
  }

  test('a body changed by one byte is refused', () => {
    const tampered = Buffer.from(BODY);
    tampered[tampered.length - 3] ^= 1;
    assert.equal(isValidSignature(tampered, sign(BODY), SECRET), false);
  });

  test('an empty secret never validates anything', () => {
    assert.equal(isValidSignature(BODY, sign(BODY, ''), ''), false);
  });

  test('the check never throws, whatever it is given', () => {
    for (const v of [undefined, null, {}, [], Symbol('x'), 1n, () => 1]) assert.doesNotThrow(() => isValidSignature(BODY, v, SECRET));
  });
});

describe('unpacking a gzipped body', () => {
  test('a plain body is returned as it is', () => {
    assert.deepEqual(unpackBody(BODY), BODY);
  });

  test('a gzipped body is unpacked, and the signature is over the unpacked bytes', () => {
    const unpacked = unpackBody(gzipSync(BODY));
    assert.deepEqual(unpacked, BODY);
    assert.equal(isValidSignature(unpacked, sign(BODY), SECRET), true);
  });

  test('a body that unpacks to more than the limit is refused (zip bomb)', () => {
    const bomb = gzipSync(Buffer.alloc(MAX_UNPACKED_BYTES + 1, 0x61));
    assert.ok(bomb.length < 10_000, 'the bomb itself is small');
    assert.throws(() => unpackBody(bomb));
  });

  test('a damaged gzip body is refused', () => {
    const broken = gzipSync(BODY);
    assert.throws(() => unpackBody(broken.subarray(0, broken.length - 6)));
  });
});
