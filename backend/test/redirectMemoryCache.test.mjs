// C19: in-process LRU of redirect lookups. Run: node --test test/redirectMemoryCache.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRedirectMemoryCache } from '../src/services/redirectMemoryCache.js';

const link = (id) => ({ id, longUrl: `https://example.com/${id}`, isActive: true, expiresAt: null });

function activeCache(options) {
  const cache = createRedirectMemoryCache(options);
  cache.setActive(true);
  return cache;
}

test('bypassed until the invalidation channel is subscribed', () => {
  const cache = createRedirectMemoryCache({ max: 10 });
  assert.equal(cache.enabled, false);
  assert.equal(cache.remember('abc', link('1'), cache.lookupStarted()), false);
  assert.equal(cache.get('abc'), null);
  cache.setActive(true);
  assert.equal(cache.enabled, true);
  assert.equal(cache.remember('abc', link('1'), cache.lookupStarted()), true);
  assert.deepEqual(cache.get('abc'), link('1'));
});

test('keeps the most recently used links and drops the least recently used when full', () => {
  const cache = activeCache({ max: 3 });
  for (const code of ['a', 'b', 'c']) cache.remember(code, link(code), cache.lookupStarted());
  cache.get('a'); // a is now the most recently used; b is the least
  cache.remember('d', link('d'), cache.lookupStarted());
  assert.equal(cache.size(), 3);
  assert.equal(cache.get('b'), null);
  for (const code of ['a', 'c', 'd']) assert.deepEqual(cache.get(code), link(code));
});

test('entries expire after the TTL', () => {
  let now = 1000;
  const cache = activeCache({ max: 10, ttlMs: 30000, now: () => now });
  cache.remember('abc', link('1'), cache.lookupStarted());
  now += 29999;
  assert.ok(cache.get('abc'));
  now += 30001; // get() does not extend the TTL
  assert.equal(cache.get('abc'), null);
  assert.equal(cache.size(), 0);
});

test('a forget removes the link, and a lookup that started before the forget cannot store the old value', () => {
  const cache = activeCache({ max: 10 });
  cache.remember('abc', link('old'), cache.lookupStarted());
  const inFlight = cache.lookupStarted(); // e.g. a Redis read of the old value is on its way
  cache.forget(['abc']);
  assert.equal(cache.get('abc'), null);
  assert.equal(cache.remember('abc', link('old'), inFlight), false);
  assert.equal(cache.get('abc'), null);
  // A lookup that starts after the forget reads the new value and may store it.
  assert.equal(cache.remember('abc', link('new'), cache.lookupStarted()), true);
  assert.deepEqual(cache.get('abc'), link('new'));
  // Other links are unaffected by that forget.
  const other = cache.lookupStarted();
  cache.forget(['abc']);
  assert.equal(cache.remember('xyz', link('x'), other), true);
});

test('forget-all and a reconnect empty the cache and refuse lookups that were in flight', () => {
  const cache = activeCache({ max: 10 });
  cache.remember('a', link('a'), cache.lookupStarted());
  const before = cache.lookupStarted();
  cache.forget(['*']);
  assert.equal(cache.size(), 0);
  assert.equal(cache.remember('a', link('a'), before), false);

  cache.remember('b', link('b'), cache.lookupStarted());
  const beforeDisconnect = cache.lookupStarted();
  cache.setActive(false); // subscription lost: messages may be missed from now on
  assert.equal(cache.get('b'), null);
  cache.setActive(true);
  assert.equal(cache.size(), 0);
  assert.equal(cache.remember('b', link('b'), beforeDisconnect), false);
  assert.equal(cache.remember('b', link('b'), cache.lookupStarted()), true);
});

test('max 0 turns the cache off', () => {
  const cache = activeCache({ max: 0 });
  assert.equal(cache.enabled, false);
  assert.equal(cache.remember('a', link('a'), cache.lookupStarted()), false);
  assert.equal(cache.get('a'), null);
});

test('the forget bookkeeping stays bounded under many forgets', () => {
  const cache = activeCache({ max: 10 });
  const started = cache.lookupStarted();
  for (let i = 0; i < 25000; i++) cache.forget([`code${i}`]);
  // After the bookkeeping was reset, a lookup from before it is refused (it may have missed a forget).
  assert.equal(cache.remember('code1', link('1'), started), false);
  assert.equal(cache.remember('code1', link('1'), cache.lookupStarted()), true);
});
