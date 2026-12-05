import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { isolateObjectProperty, type PayloadRequest } from 'payload';
import { cmsConfigured, getCMSEntries, mergePair, PUBLIC_PAGE_SIZE, readCMSArticle, readCMSSummaries, type CMSReader } from '../../src/lib/cms';
import { decodePublicArticle } from '../../src/collections/public-articles';
import { readPairedArticles } from '../../src/collections/Articles';
import { publishedArticleWhere } from '../../src/collections/access';
import { GET, POST } from '../../src/app/(payload)/api/[...slug]/route';

test('only fully empty CMS configuration permits demo; partial and weak settings fail before imports', async () => {
  const originalURL = process.env.DATABASE_URL;
  const originalSecret = process.env.PAYLOAD_SECRET;
  try {
    for (const [url, secret] of [['', ''], ['   ', '   ']]) {
      process.env.DATABASE_URL = url;
      process.env.PAYLOAD_SECRET = secret;
      assert.equal(cmsConfigured(), false);
      assert.equal(await getCMSEntries(), null);
      const response = await GET(new Request('http://localhost/api/articles'), { params: Promise.resolve({ slug: ['articles'] }) });
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    }
    for (const [url, secret] of [['   ', 'test-only'], ['postgresql://unused.invalid/test', '']]) {
      process.env.DATABASE_URL = url;
      process.env.PAYLOAD_SECRET = secret;
      assert.throws(cmsConfigured, /Incomplete CMS configuration/);
      await assert.rejects(getCMSEntries(), /Incomplete CMS configuration/);
    }
    process.env.DATABASE_URL = 'postgresql://unused.invalid/test';
    process.env.PAYLOAD_SECRET = 'test-only-not-a-real-secret';
    assert.throws(cmsConfigured, /at least 32 random characters/);
    await assert.rejects(getCMSEntries(), /at least 32 random characters/);
    process.env.PAYLOAD_SECRET = 'test-only-not-a-real-secret-32-characters';
    assert.equal(cmsConfigured(), true);
    // Never initialize a real adapter in unit tests.
  } finally {
    if (originalURL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalURL;
    if (originalSecret === undefined) delete process.env.PAYLOAD_SECRET;
    else process.env.PAYLOAD_SECRET = originalSecret;
  }
});

test('REST guards fail safely before loading a database for invalid configuration, origins and large bodies', async () => {
  const previous = { DATABASE_URL: process.env.DATABASE_URL, PAYLOAD_SECRET: process.env.PAYLOAD_SECRET, CMS_SERVER_URL: process.env.CMS_SERVER_URL };
  const context = { params: Promise.resolve({ slug: ['articles'] }) };
  try {
    process.env.DATABASE_URL = 'postgresql://unused.invalid/test';
    process.env.PAYLOAD_SECRET = '';
    const unavailable = await GET(new Request('http://localhost/api/articles'), context);
    assert.equal(unavailable.status, 503);
    assert.doesNotMatch(await unavailable.text(), /postgresql|PAYLOAD_SECRET|stack|unused/);
    process.env.PAYLOAD_SECRET = 'test-only-not-a-real-secret-32-characters';
    process.env.CMS_SERVER_URL = 'https://example.org';
    const foreign = await POST(new Request('https://example.org/api/articles', { method: 'POST', headers: { Origin: 'https://other.example' }, body: '{}' }), context);
    assert.equal(foreign.status, 403);
    const large = await POST(new Request('https://example.org/api/articles', { method: 'POST', headers: { Origin: 'https://example.org', 'Content-Length': '999999' }, body: '{}' }), context);
    assert.equal(large.status, 413);
    assert.equal(large.headers.get('Cache-Control'), 'private, no-store');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

function article(locale: 'ar' | 'en', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: locale === 'ar' ? 1 : 2, locale, translationKey: 'pair-one', section: 'people', slug: 'sample-person',
    title: locale === 'ar' ? 'عنوان تجريبي' : 'Test title', summary: 'Summary', category: 'Category',
    _status: 'published', reviewStatus: 'approved',
    body: [{ heading: 'Heading', text: 'Text' }], sources: [{ title: 'Reference', url: 'https://example.org/reference' }],
    ...overrides,
  };
}

type FindOptions = Parameters<CMSReader['find']>[0] & { select?: Record<string, unknown>; populate?: Record<string, unknown>; pagination?: boolean };

/** Typed double of the Local API: applies page/limit like Payload and records every call. */
function reader(docs: unknown[], calls: FindOptions[] = []): CMSReader {
  return { find: async (options) => {
    const query = options as FindOptions;
    calls.push(query);
    const limit = query.limit ?? 10;
    const page = query.page ?? 1;
    return { docs: docs.slice((page - 1) * limit, page * limit) };
  } };
}

/** Listing tests use the summary reader; content tests use the article reader for the same documents. */
async function full(docs: unknown[]) {
  return readCMSArticle(reader(docs), 'people', 'sample-person');
}

test('listing reads select display fields only, skip COUNT(*) and keep anonymous published access', async () => {
  const calls: FindOptions[] = [];
  const many = Array.from({ length: 230 }, (_, index) => article(index % 2 ? 'en' : 'ar', {
    id: index + 1, translationKey: `pair-${Math.floor(index / 2)}`, slug: `person-${Math.floor(index / 2)}`,
  }));
  const entries = await readCMSSummaries(reader(many, calls));
  assert.equal(entries.length, 115, 'pairs split across page boundaries stay complete');
  assert.deepEqual(calls.map(call => call.page), [1, 2, 3], 'a short page ends the read without a count query');
  for (const call of calls) {
    assert.equal(call.collection, 'articles');
    assert.equal(call.overrideAccess, false);
    assert.equal(call.user, null);
    assert.equal(call.draft, false);
    assert.equal(call.pagination, false, 'no COUNT(*) per page');
    assert.equal(call.limit, PUBLIC_PAGE_SIZE);
    assert.deepEqual(call.where, { and: [publishedArticleWhere, {}] });
    for (const field of ['body', 'facts', 'sources', 'authors', 'reviewedBy']) assert.equal(call.select?.[field], undefined, field);
    for (const field of ['title', 'summary', 'image', 'parent', 'related', 'categoryRef', 'seoTitle', 'noIndex', 'updatedAt']) assert.equal(call.select?.[field], true, field);
    assert.deepEqual(call.populate?.articles, { section: true, slug: true, translationKey: true });
    assert.equal((call.populate?.media as Record<string, unknown>).alt, undefined, 'media alt and internals stay unread');
  }
  for (const entry of entries) assert.ok(!('body' in entry) && !('facts' in entry) && !('sources' in entry));
  assert.deepEqual(await readCMSSummaries(reader([article('ar')])), [], 'an orphan translation is never listed');
  assert.deepEqual(await readCMSSummaries(reader([])), []);
});

test('article reads one route with its text and never load the whole inventory', async () => {
  const calls: FindOptions[] = [];
  const docs = [article('ar'), article('en')];
  const entry = await readCMSArticle(reader(docs, calls), 'people', 'sample-person');
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.overrideAccess, false);
  assert.equal(call.user, null);
  assert.equal(call.draft, false);
  assert.equal(call.pagination, false);
  assert.ok((call.limit ?? 0) <= 3, 'at most the pair plus one duplicate to detect corruption');
  assert.deepEqual(call.where, { and: [publishedArticleWhere, { and: [{ section: { equals: 'people' } }, { slug: { equals: 'sample-person' } }] }] });
  for (const field of ['body', 'facts', 'sources']) assert.equal(call.select?.[field], true, field);
  assert.equal(call.select?.authors, undefined);
  assert.equal(entry?.title.en, 'Test title');
  assert.deepEqual(entry?.sources, [{ title: { ar: 'Reference', en: 'Reference' }, url: 'https://example.org/reference' }]);
  assert.equal(await readCMSArticle(reader([]), 'people', 'missing'), null);
  assert.equal(await readCMSArticle(reader([article('ar')]), 'people', 'sample-person'), null, 'no valid translation: not found, not an error');
  await assert.rejects(readCMSArticle(reader([article('ar'), article('ar', { id: 3 }), article('en')]), 'people', 'sample-person'), /inconsistent bilingual/);
});

test('runtime decoder rejects malformed or nonpublic documents before array access', async () => {
  const bad: unknown[] = [null, [], 42, article('ar', { locale: 'fr' }), article('ar', { section: '../other' }),
    article('ar', { body: null }), article('ar', { body: [null] }), article('ar', { body: [] }),
    article('ar', { facts: [3] }), article('ar', { sources: {} }), article('ar', { title: '' }),
    article('ar', { sources: [{ title: 'Bad', url: 'https://user:secret@example.org' }] }),
    article('ar', { _status: 'draft' }), article('ar', { reviewStatus: 'draft' }),
    article('ar', { image: { published: true, url: 42 } }), article('ar', { imageAlt: 42 }),
  ];
  for (const doc of bad) {
    assert.throws(() => decodePublicArticle(doc), /invalid approved article/);
    await assert.rejects(full([doc, article('en')]), /invalid approved article/);
  }
  // Listings validate every field they read and ignore text they do not read.
  for (const doc of [null, 42, article('ar', { locale: 'fr' }), article('ar', { title: '' }), article('ar', { _status: 'draft' }), article('ar', { imageAlt: 42 })]) {
    await assert.rejects(readCMSSummaries(reader([doc])), /invalid approved article/);
  }
});

test('inconsistent canonical pairs fail without silently overwriting or returning demo', async () => {
  for (const override of [
    // The article read is filtered by route, so section/slug mismatches are covered by the listing checks below.
    { translationKey: 'different' }, { period: '1932' }, { kind: 'ruler' },
    { facts: [{ label: 'Label', value: 'Value' }] },
    { body: [{ heading: 'One', text: 'Text' }, { heading: 'Two', text: 'Text' }] },
    { sources: [{ title: 'Other', url: 'https://example.org/other' }] }, { image: 99 },
  ]) {
    await assert.rejects(full([article('ar'), article('en', override)]), /inconsistent bilingual/);
  }
  for (const override of [{ section: 'history' }, { slug: 'different' }, { period: '1932' }, { kind: 'ruler' }, { image: 99 }]) {
    await assert.rejects(readCMSSummaries(reader([article('ar'), article('en', override)])), /inconsistent bilingual/);
  }
  assert.equal(mergePair(decodePublicArticle(article('ar')), decodePublicArticle(article('en', { translationKey: 'other' }))), null);
  await assert.rejects(readCMSSummaries(reader([article('ar'), article('ar', { id: 3 }), article('en')])), /inconsistent bilingual/);
  await assert.rejects(readCMSSummaries(reader([article('ar'), article('en'),
    article('ar', { id: 3, translationKey: 'second' }), article('en', { id: 4, translationKey: 'second' })])), /inconsistent bilingual/);
  const failure = new Error('Database read failed');
  await assert.rejects(readCMSSummaries({ find: async () => { throw failure; } }), (error: unknown) => error === failure);
  await assert.rejects(readCMSArticle({ find: async () => { throw failure; } }, 'people', 'sample-person'), (error: unknown) => error === failure);
});

test('images require the same released asset and bilingual alt; fallback describes Diriyah honestly', async () => {
  const media = { id: 7, published: true, url: '/api/media/file/photo.webp' };
  const run = async (ar: Record<string, unknown>, en = ar) => (await full([article('ar', ar), article('en', en)]))!;
  assert.equal((await run({ image: media, imageAlt: 'Actual image description' })).image, media.url);
  for (const url of ['https://bucket.example.org/photo.webp', 'https://bucket.example.org/api/media/file/photo.webp',
    '/api/media/file/photo.webp?token=secret', '/api/media/file/photo.webp#fragment', 'https://[', 'javascript:alert(1)']) {
    const entry = await run({ image: { ...media, url }, imageAlt: 'Person title' });
    assert.equal(entry.image, '/images/diriyah.jpg');
    // The same honest fallback serves people, regions and sites: it never claims to depict the subject.
    assert.match(entry.imageAlt.en, /Diriyah.*not an image of the article subject/);
    assert.match(entry.imageAlt.ar, /الدرعية/);
  }
  for (const image of [null, 7, { ...media, published: false }, media]) {
    const entry = await run({ image });
    assert.equal(entry.image, '/images/diriyah.jpg');
    assert.notEqual(entry.imageAlt.en, entry.title.en);
  }
  await assert.rejects(run({ image: media, imageAlt: 'Photo' }, { image: { ...media, id: 8 }, imageAlt: 'Photo' }), /inconsistent bilingual/);
  await assert.rejects(run({ image: media, imageAlt: 'Photo' }, { image: { ...media, url: '/api/media/file/other.webp' }, imageAlt: 'Photo' }), /inconsistent bilingual/);
  // Listing and article reads agree on every listing field (cards, SEO and the article page show the same data).
  const docs = [article('ar', { image: media, imageAlt: 'صورة', seoTitle: 'SEO', canonicalURL: 'https://example.org/x' }), article('en', { image: media, imageAlt: 'Photo' })];
  const [summary] = await readCMSSummaries(reader(docs));
  const detail: Record<string, unknown> = { ...(await full(docs))! };
  for (const key of ['facts', 'body', 'sources']) delete detail[key];
  assert.deepEqual(summary, detail);
});

test('a linked subsection of the same section names the category; otherwise the article text is kept', async () => {
  const run = async (ar: Record<string, unknown>, en = ar) => (await readCMSSummaries(reader([article('ar', ar), article('en', en)])))[0];
  const plain = await run({});
  const subsection = (overrides: Record<string, unknown> = {}) => ({ id: 5, nameAr: ' الفن ', nameEn: 'Arts', section: plain.section, ...overrides });
  assert.deepEqual((await run({ categoryRef: subsection() })).category, { ar: 'الفن', en: 'Arts' });
  for (const categoryRef of [5, null, subsection({ section: 'other-section' }), subsection({ nameEn: '' }), 'bad']) {
    assert.deepEqual((await run({ categoryRef })).category, plain.category, JSON.stringify(categoryRef));
  }
  assert.deepEqual((await run({ categoryRef: subsection() }, { categoryRef: subsection({ id: 6 }) })).category, plain.category);
});

type AdapterOptions = Parameters<PayloadRequest['payload']['db']['find']>[0];
function anonymous(find: (options: AdapterOptions) => Promise<{ docs: unknown[] }>): PayloadRequest {
  // Minimal typed double, not a real PayloadRequest or database adapter.
  return { user: null, context: { skipPairCheck: true }, payload: { db: { find } } } as unknown as PayloadRequest;
}
/** Adapter double that applies page/limit; the access check must find the last page without a count. */
const pages = (docs: unknown[]) => async (options: AdapterOptions) => {
  const limit = options.limit ?? 10;
  const page = options.page ?? 1;
  return { docs: docs.slice((page - 1) * limit, page * limit) };
};

test('anonymous access uses a nonrecursive fixed adapter query and denies orphan/mismatched IDs', async () => {
  for (const docs of [[], [article('ar')], [article('ar'), article('en', { slug: 'different' })],
    [article('ar'), article('en', { translationKey: 'other' })], [article('ar'), article('en', { image: 7 })],
    [article('ar'), article('en', { facts: [{ label: 'L', value: 'V' }] })],
    [article('ar'), article('en', { body: [{ heading: 'A', text: 'T' }, { heading: 'B', text: 'T' }] })],
    [article('ar'), article('en', { sources: [{ title: 'Other', url: 'https://example.org/other' }] })],
    [article('ar', { body: [] }), article('en', { body: [] })],
    [article('ar', { categoryRef: 1 }), article('en', { categoryRef: 2 })],
    [article('ar', { authors: [3, 4] }), article('en', { authors: [4, 3] })]]) {
    assert.deepEqual(await readPairedArticles({ req: anonymous(pages(docs)) }),
      { and: [publishedArticleWhere, { id: { in: [] } }] });
  }
  const seen: number[] = [];
  const many = Array.from({ length: 201 }, (_, index) => article(index % 2 ? 'en' : 'ar', { id: index + 1, translationKey: `k${Math.floor(index / 2)}`, slug: `s${Math.floor(index / 2)}` }));
  const req = anonymous(async (options) => {
    assert.equal(options.req, req);
    assert.equal(options.collection, 'articles');
    assert.deepEqual(options.where, publishedArticleWhere);
    assert.equal(options.versions, undefined);
    assert.equal(options.draftsEnabled, false);
    assert.equal(options.joins, false);
    assert.equal(options.pagination, false, 'no COUNT(*) per page');
    // Pairing compares row counts and source URLs only; article text never leaves the database here.
    assert.deepEqual(options.select?.body, { id: true });
    assert.deepEqual(options.select?.facts, { id: true });
    assert.deepEqual(options.select?.sources, { url: true });
    for (const field of ['title', 'summary', 'category', 'imageAlt']) assert.equal(options.select?.[field as keyof typeof options.select], undefined, field);
    seen.push(options.page ?? 1);
    return pages(many)(options);
  });
  const result = await readPairedArticles({ req }) as { and: [unknown, { id: { in: number[] } }] };
  assert.equal(result.and[1].id.in.length, 200, 'the trailing orphan is excluded');
  assert.deepEqual(seen, [1, 2, 3]);
  await assert.rejects(async () => readPairedArticles({ req: anonymous(async () => { throw new Error('Adapter failure'); }) }), /Adapter failure/);
});

test('anonymous pair decisions are shared within one request only; staff reads bypass pair discovery', async () => {
  let docs = [article('ar'), article('en')];
  let reads = 0;
  const find = async (options: AdapterOptions) => { reads += 1; return pages(docs)(options); };
  const req = anonymous(find);
  // Relationship population and multi-page reads of one request reuse the check.
  assert.deepEqual(await readPairedArticles({ req }), { and: [publishedArticleWhere, { id: { in: [1, 2] } }] });
  assert.deepEqual(await readPairedArticles({ req }), { and: [publishedArticleWhere, { id: { in: [1, 2] } }] });
  assert.equal(reads, 1);
  // Payload wraps the same request in per-operation proxies (pages, population); they share the check too.
  const proxied = isolateObjectProperty(isolateObjectProperty(req, 'transactionID'), 'transactionID');
  assert.notEqual(proxied, req);
  assert.deepEqual(await readPairedArticles({ req: proxied }), { and: [publishedArticleWhere, { id: { in: [1, 2] } }] });
  assert.equal(reads, 1);
  // A new request notices an unpublished translation immediately.
  docs = [article('ar')];
  assert.deepEqual(await readPairedArticles({ req: anonymous(find) }), { and: [publishedArticleWhere, { id: { in: [] } }] });
  assert.equal(reads, 2);
  // A failed check is not reused.
  let fail = true;
  const flaky = anonymous(async (options) => { if (fail) throw new Error('Adapter failure'); return pages([article('ar'), article('en')])(options); });
  await assert.rejects(async () => readPairedArticles({ req: flaky }), /Adapter failure/);
  fail = false;
  assert.deepEqual(await readPairedArticles({ req: flaky }), { and: [publishedArticleWhere, { id: { in: [1, 2] } }] });
  for (const role of ['administrator', 'reviewer', 'editor', 'translator']) {
    const staff = { user: { id: 1, collection: 'users', role } } as unknown as PayloadRequest;
    assert.equal(await readPairedArticles({ req: staff }), true);
  }
});

test('admin imports base CSS and one supplied Zain stylesheet, and all admin metadata is noindex', async () => {
  const root = new URL('../../src/app/(payload)/', import.meta.url);
  const [layout, css, page] = await Promise.all([
    readFile(new URL('layout.tsx', root), 'utf8'), readFile(new URL('admin.css', root), 'utf8'),
    readFile(new URL('admin/[[...segments]]/page.tsx', root), 'utf8'),
  ]);
  assert.match(layout, /import '@payloadcms\/next\/css'/);
  assert.match(layout, /import '\.\/admin.css'/);
  assert.equal(layout.includes('fonts.googleapis.com'), false);
  assert.equal(css.match(/@import/g)?.length, 1);
  assert.ok(css.includes('https://fonts.googleapis.com/css2?family=Zain:ital,wght@0,200;0,300;0,400;0,700;0,800;0,900;1,300;1,400&display=swap'));
  assert.match(css, /--font-body: 'Zain', sans-serif/);
  assert.match(css, /button,[\s\S]*input,[\s\S]*select,[\s\S]*textarea/);
  assert.match(layout, /robots: \{ index: false, follow: false \}/);
  assert.equal(page.match(/robots: \{ index: false, follow: false \}/g)?.length, 2);
});
