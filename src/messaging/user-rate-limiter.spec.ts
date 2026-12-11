/** B5: the per-user request limit. Pure logic with a fake clock, no database. */
import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { UserRateLimiter } from './user-rate-limiter';

describe('UserRateLimiter (fake clock)', () => {
  test('lets `limit` requests through in a window and refuses the next one', () => {
    const now = 1_000;
    const limiter = new UserRateLimiter(() => now);
    for (let i = 0; i < 20; i++) assert.equal(limiter.allow('alice', 20, 60_000), true, `request ${i + 1}`);
    assert.equal(limiter.allow('alice', 20, 60_000), false);
    assert.equal(limiter.allow('alice', 20, 60_000), false);
  });

  test('each user has their own count', () => {
    const limiter = new UserRateLimiter(() => 1_000);
    for (let i = 0; i < 20; i++) limiter.allow('alice', 20, 60_000);
    assert.equal(limiter.allow('alice', 20, 60_000), false);
    assert.equal(limiter.allow('bob', 20, 60_000), true);
  });

  test('the count starts again once the window has passed', () => {
    let now = 1_000;
    const limiter = new UserRateLimiter(() => now);
    for (let i = 0; i < 20; i++) limiter.allow('alice', 20, 60_000);
    assert.equal(limiter.allow('alice', 20, 60_000), false);
    now += 59_999;
    assert.equal(limiter.allow('alice', 20, 60_000), false, 'still inside the window');
    now += 1;
    assert.equal(limiter.allow('alice', 20, 60_000), true, 'window over');
  });

  test('refused requests do not extend the window', () => {
    let now = 0;
    const limiter = new UserRateLimiter(() => now);
    for (let i = 0; i < 3; i++) limiter.allow('alice', 3, 1_000);
    now = 900;
    assert.equal(limiter.allow('alice', 3, 1_000), false);
    now = 1_000;
    assert.equal(limiter.allow('alice', 3, 1_000), true);
  });

  test('forgets finished windows, so memory does not grow with every user ever seen', () => {
    let now = 0;
    const limiter = new UserRateLimiter(() => now);
    for (let i = 0; i < 5_000; i++) limiter.allow(`user-${i}`, 20, 1_000);
    now = 10_000;
    limiter.allow('someone-new', 20, 1_000);
    assert.ok(limiter.size() <= 1, `kept ${limiter.size()} entries`);
  });
});
