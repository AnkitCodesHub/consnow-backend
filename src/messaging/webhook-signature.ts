/**
 * Checking that a webhook really comes from Stream.
 *
 * Stream signs every webhook: the header "X-Signature" is the HMAC-SHA256 (as hex) of the body,
 * with our Stream API secret as the key. Whoever does not know the secret cannot make a valid
 * signature, so a valid one proves the body is Stream's and was not changed on the way.
 * Stream signs the UNCOMPRESSED body; if it sends the body gzipped, unpack it first.
 *
 * Nothing in here parses JSON: the signature is checked on the raw bytes, before anything else.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

/** The most a gzipped webhook may grow to when unpacked. Protects against "zip bombs". */
export const MAX_UNPACKED_BYTES = 1024 * 1024;

/** Unpacks the body if it is gzipped, and returns it as is otherwise. Throws if it unpacks to more than the limit. */
export function unpackBody(raw: Buffer): Buffer {
  const looksGzipped = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  return looksGzipped ? gunzipSync(raw, { maxOutputLength: MAX_UNPACKED_BYTES }) : raw;
}

/** True only if `signature` is the correct hex HMAC-SHA256 of `body` for this secret. Never throws. */
export function isValidSignature(body: Buffer, signature: unknown, secret: string): boolean {
  // An empty secret would make every signature guessable, so it never validates anything.
  if (typeof signature !== 'string' || secret.length === 0) return false;
  // Exactly 64 hex characters (32 bytes). Anything else is wrong, and is not compared at all.
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  // Constant-time comparison: how long it takes does not reveal how many characters matched.
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}
