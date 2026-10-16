import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { effectiveMethod, invalidatePublicContent, invalidatesPublicContent, publicCache, PUBLIC_CONTENT_TTL_SECONDS } from '../../src/lib/public-cache';

test('the public cache has no 2 MB limit, shares one read between concurrent misses and freezes values', async () => {
  let reads = 0;
  const big = { entries: Array.from({ length: 3000 }, (_, index) => ({ index, body: 'x'.repeat(1000) })) }; // ~3 MB
  const cached = publicCache(async () => { reads += 1; await new Promise(resolve => setTimeout(resolve, 10)); return big; }, `test-big-${Math.random()}`);
  const [a, b, c] = await Promise.all([cached(), cached(), cached()]);
  assert.equal(reads, 1, 'concurrent misses share one database read');
  assert.equal(a, b); assert.equal(b, c);
  assert.equal(await cached(), a);
  assert.equal(reads, 1, 'served from memory afterwards');
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.entries[0]), 'shared values cannot be mutated by a request');
});

test('invalidation forces a fresh read; expiry serves the last value while refreshing; failures are not cached', async () => {
  let version = 0;
  let fail = false;
  const cached = publicCache(async () => { if (fail) throw new Error('database down'); version += 1; return { version }; }, `test-life-${Math.random()}`, 0.05);
  assert.equal((await cached()).version, 1);
  invalidatePublicContent();
  assert.equal((await cached()).version, 2, 'a write is visible on the next request');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal((await cached()).version, 2, 'stale value served immediately after the TTL');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await cached()).version, 3, 'background refresh replaced it');
  invalidatePublicContent();
  fail = true;
  await assert.rejects(cached(), /database down/);
  fail = false;
  assert.equal((await cached()).version, 4, 'the failure was not cached');
});

test('only accepted REST writes to public content collections expire the shared cache', () => {
  for (const collection of ['articles', 'media', 'categories', 'sections', 'authors', 'sources']) {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      assert.equal(invalidatesPublicContent(method, collection, 200), true, `${method} ${collection}`);
      assert.equal(invalidatesPublicContent(method, collection, 400), true, 'partial bulk failures may still commit');
      assert.equal(invalidatesPublicContent(method, collection, 401), false);
      assert.equal(invalidatesPublicContent(method, collection, 403), false);
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.equal(invalidatesPublicContent(method, collection, 200), false);
  }
  for (const collection of ['users', 'page-views', 'analytics', undefined]) {
    assert.equal(invalidatesPublicContent('POST', collection, 200), false);
  }
  assert.ok(PUBLIC_CONTENT_TTL_SECONDS > 0 && PUBLIC_CONTENT_TTL_SECONDS <= 300);
});

test('admin read queries sent as POST with a GET method override never expire the cache', () => {
  for (const header of ['X-Payload-HTTP-Method-Override', 'X-HTTP-Method-Override']) {
    const read = { headers: new Headers({ [header]: 'GET' }) };
    assert.equal(effectiveMethod('POST', read), 'GET');
    assert.equal(invalidatesPublicContent(effectiveMethod('POST', read), 'articles', 200), false);
  }
  assert.equal(effectiveMethod('POST', { headers: new Headers({ 'X-Payload-HTTP-Method-Override': 'DELETE' }) }), 'POST');
  assert.equal(effectiveMethod('PATCH', { headers: new Headers({ 'X-Payload-HTTP-Method-Override': 'GET' }) }), 'PATCH');
  assert.equal(effectiveMethod('POST', { headers: new Headers() }), 'POST');
});

test('public reads use the shared cache without authenticated or draft access', async () => {
  const [cms, sections, route] = await Promise.all([
    readFile('src/lib/cms.ts', 'utf8'), readFile('src/lib/sections.ts', 'utf8'),
    readFile('src/app/(payload)/api/[...slug]/route.ts', 'utf8'),
  ]);
  assert.match(cms, /publicCache\([\s\S]*readCMSEntries[\s\S]*'cms-entries:v\d+'\)/);
  assert.match(sections, /publicCache\([\s\S]*readSections[\s\S]*'cms-sections'\)/);
  for (const source of [cms, sections]) {
    assert.match(source, /overrideAccess: false/);
    assert.match(source, /user: null/);
    assert.doesNotMatch(source, /draft: true|overrideAccess: true/);
  }
  const call = route.indexOf('routes[`REST_${method}`]');
  const invalidate = route.indexOf('invalidatePublicContent();');
  assert.ok(call >= 0 && invalidate > call, 'expire only after Payload has completed the operation');
});
