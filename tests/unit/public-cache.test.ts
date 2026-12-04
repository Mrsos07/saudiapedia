import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { effectiveMethod, invalidateIfPublicContentChanged, invalidatePublicContent, markPublicContentChanged, publicCache, publicCacheFor, publicContentChanged, PUBLIC_CONTENT_TTL_SECONDS } from '../../src/lib/public-cache';
import { markArticleChange, markArticleDelete, markMediaChange, markMediaDelete, markNavigationChange, markNavigationDelete } from '../../src/collections/public-content';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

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

type HookArgs = { doc?: Record<string, unknown>; previousDoc?: Record<string, unknown>; req: object };
const runChange = (hook: unknown, args: HookArgs) => (hook as (args: HookArgs) => unknown)(args);

test('only committed writes that change public content mark the request; drafts and reads do not', () => {
  const published = { _status: 'published' };
  const draft = { _status: 'draft' };
  const cases: [unknown, HookArgs, boolean][] = [
    [markArticleChange, { doc: published, previousDoc: draft, req: {} }, true], // publish
    [markArticleChange, { doc: draft, previousDoc: published, req: {} }, true], // unpublish (incl. edits that reset approval)
    [markArticleChange, { doc: published, previousDoc: published, req: {} }, true],
    [markArticleChange, { doc: draft, previousDoc: draft, req: {} }, false], // never-public draft
    [markArticleChange, { doc: draft, req: {} }, false], // new draft
    [markArticleDelete, { doc: published, req: {} }, true],
    [markArticleDelete, { doc: draft, req: {} }, false],
    [markMediaChange, { doc: { published: true }, previousDoc: { published: false }, req: {} }, true],
    [markMediaChange, { doc: { published: false }, previousDoc: { published: true }, req: {} }, true], // revoked by an edit
    [markMediaChange, { doc: { published: false }, previousDoc: { published: false }, req: {} }, false],
    [markMediaDelete, { doc: { published: true }, req: {} }, true],
    [markNavigationChange, { doc: {}, req: {} }, true],
    [markNavigationDelete, { doc: {}, req: {} }, true],
  ];
  for (const [hook, args, expected] of cases) {
    runChange(hook, args);
    assert.equal(publicContentChanged(args.req), expected, JSON.stringify(args));
  }
});

test('invalidation happens once per changed request and never for unchanged ones', async () => {
  let version = 0;
  const cached = publicCache(async () => ({ version: ++version }), `test-commit-${Math.random()}`);
  assert.equal((await cached()).version, 1);
  const read = {};
  assert.equal(invalidateIfPublicContentChanged(read), false, 'reads and failed writes never ran change hooks');
  assert.equal((await cached()).version, 1, 'cache kept');
  const write = {};
  markPublicContentChanged(write);
  assert.equal(invalidateIfPublicContentChanged(write), true);
  assert.equal(invalidateIfPublicContentChanged(write), false, 'the marker is consumed');
  assert.equal((await cached()).version, 2, 'next request reads fresh data');
});

test('the REST route invalidates from commit markers, not from method or status', async () => {
  const route = await readFile('src/app/(payload)/api/[...slug]/route.ts', 'utf8');
  assert.doesNotMatch(route, /invalidatesPublicContent|effectiveMethod|response\.status[^;]*invalidate/);
  const call = route.indexOf('routes[`REST_${method}`]');
  const invalidate = route.indexOf('invalidateIfPublicContentChanged(request)');
  assert.ok(call >= 0 && invalidate > call, 'expire only after Payload has completed (committed) the operation');
  for (const file of ['src/collections/Articles.ts', 'src/collections/Media.ts', 'src/collections/Categories.ts', 'src/collections/Sections.ts']) {
    assert.match(await readFile(file, 'utf8'), /afterChange: \[mark\w+Change\], afterDelete: \[mark\w+Delete\]/, file);
  }
  const tools = await readFile('src/mcp/tools.ts', 'utf8');
  assert.doesNotMatch(tools, /invalidatePublicContent\(\)/, 'MCP writes invalidate only via commit markers');
  assert.match(tools, /commitTransaction\(req\);\s*\/\/[^\n]*\n\s*invalidateIfPublicContentChanged\(req\)/);
});

test('admin read queries sent as POST with a GET method override are still recognized as reads', () => {
  for (const header of ['X-Payload-HTTP-Method-Override', 'X-HTTP-Method-Override']) {
    assert.equal(effectiveMethod('POST', { headers: new Headers({ [header]: 'GET' }) }), 'GET');
  }
  assert.equal(effectiveMethod('POST', { headers: new Headers({ 'X-Payload-HTTP-Method-Override': 'DELETE' }) }), 'POST');
  assert.equal(effectiveMethod('PATCH', { headers: new Headers({ 'X-Payload-HTTP-Method-Override': 'GET' }) }), 'PATCH');
  assert.equal(effectiveMethod('POST', { headers: new Headers() }), 'POST');
});

test('keyed caches share single flight per key and are dropped by the same invalidation', async () => {
  const reads: string[] = [];
  const cached = publicCacheFor(async (key: string) => { reads.push(key); await new Promise(resolve => setTimeout(resolve, 5)); return { key, n: reads.length }; }, `test-keyed-${Math.random()}`);
  const [a, b, c] = await Promise.all([cached('people/a'), cached('people/a'), cached('people/b')]);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.deepEqual(reads, ['people/a', 'people/b']);
  invalidatePublicContent();
  await cached('people/a');
  assert.deepEqual(reads, ['people/a', 'people/b', 'people/a'], 'an unpublish is never served from the keyed cache');
  assert.ok(PUBLIC_CONTENT_TTL_SECONDS > 0 && PUBLIC_CONTENT_TTL_SECONDS <= 300, 'writes that bypass the hooks appear within five minutes');
});

test('each Node process keeps its own cache; another process sees changes within the TTL', async () => {
  // Two real processes (as on a multi-instance deployment): invalidation in one does not reach the other.
  const script = `
    const { publicCache, invalidatePublicContent } = await import(${JSON.stringify(new URL('../../src/lib/public-cache.ts', import.meta.url).href)});
    let reads = 0;
    const cached = publicCache(async () => ++reads, 'multi', 0.2);
    process.stdin.setEncoding('utf8');
    let queue = Promise.resolve();
    process.stdin.on('data', line => queue = queue.then(async () => {
      for (const command of line.trim().split('\\n')) {
        if (command === 'invalidate') invalidatePublicContent();
        if (command === 'wait') await new Promise(resolve => setTimeout(resolve, 250));
        if (command === 'read') process.stdout.write(String(await cached()) + '\\n');
        if (command === 'exit') process.exit(0);
      }
    }));`;
  const spawnProcess = () => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdout.setEncoding('utf8');
    const lines: string[] = [];
    const waiting: ((line: string) => void)[] = [];
    child.stdout.on('data', (chunk: string) => { for (const line of chunk.split('\n').filter(Boolean)) { const next = waiting.shift(); if (next) next(line); else lines.push(line); } });
    const send = (command: string) => child.stdin.write(`${command}\n`);
    const read = () => new Promise<string>(resolve => { const line = lines.shift(); if (line) resolve(line); else waiting.push(resolve); send('read'); });
    return { child, send, read };
  };
  const one = spawnProcess();
  const two = spawnProcess();
  try {
    assert.equal(await one.read(), '1');
    assert.equal(await two.read(), '1');
    one.send('invalidate');
    assert.equal(await one.read(), '2', 'the writing process reloads immediately');
    assert.equal(await two.read(), '1', 'the other process still serves its copy');
    two.send('wait');
    assert.equal(await two.read(), '1', 'after its TTL it serves the last value once while refreshing');
    assert.equal(await two.read(), '2', 'then the refreshed value');
  } finally {
    one.send('exit'); two.send('exit');
    await Promise.all([once(one.child, 'exit'), once(two.child, 'exit')]);
  }
});

test('public reads use the shared cache without authenticated or draft access', async () => {
  const [cms, sections] = await Promise.all([
    readFile('src/lib/cms.ts', 'utf8'), readFile('src/lib/sections.ts', 'utf8'),
  ]);
  assert.match(cms, /publicCache\([\s\S]*readCMSSummaries[\s\S]*'cms-summaries:v\d+'\)/);
  assert.match(cms, /publicCacheFor\([\s\S]*readCMSArticle[\s\S]*'cms-article:v\d+'/);
  assert.match(sections, /publicCache\([\s\S]*readSections[\s\S]*'cms-sections'\)/);
  for (const source of [cms, sections]) {
    assert.match(source, /overrideAccess: false/);
    assert.match(source, /user: null/);
    assert.doesNotMatch(source, /draft: true|overrideAccess: true/);
  }
});
