import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import type { PayloadRequest } from 'payload';
import { decodePublicArticle } from '../../src/collections/public-articles';
import { mergePair } from '../../src/lib/cms';
import { validateStructureRelations } from '../../src/collections/structure-relations';
import { childPages, isMainPage, mainPages, sectionHome } from '../../src/lib/structure';
import { sectionListing } from '../../src/lib/subsections';
import type { Entry } from '../../src/lib/encyclopedia';

const doc = (locale: 'ar' | 'en', id: number, extra: Record<string, unknown> = {}) => ({
  id, locale, _status: 'published', reviewStatus: 'approved', translationKey: 'page-key', section: 'history', slug: 'main-page',
  title: 'T', summary: 'S', category: 'C', body: [{ heading: 'H', text: 'Text' }],
  sources: [{ title: 'S', url: 'https://example.org/s' }], ...extra,
});

const entry = (key: string, extra: Partial<Entry> = {}): Entry => ({
  key, slug: key, section: 'history', title: { ar: key, en: key }, summary: { ar: 's', en: 's' }, category: { ar: 'c', en: 'c' },
  image: '/images/diriyah.jpg', imageAlt: { ar: 'a', en: 'a' }, facts: [], body: [], sources: [], status: 'published', ...extra,
});

test('public decoding defaults legacy documents to main pages and validates page fields', () => {
  const legacy = decodePublicArticle(doc('ar', 1));
  assert.equal(legacy.pageType, 'main');
  assert.equal(legacy.isSectionHome, false);
  const child = decodePublicArticle(doc('ar', 2, { pageType: 'child', isSectionHome: false, parent: { id: 1, translationKey: 'main' } }));
  assert.equal(child.pageType, 'child');
  assert.equal(child.parentKey, 'main');
  const home = decodePublicArticle(doc('ar', 3, { pageType: 'main', isSectionHome: true }));
  assert.equal(home.isSectionHome, true);
  assert.throws(() => decodePublicArticle(doc('ar', 4, { pageType: 'invalid' })), /invalid approved article/);
  assert.throws(() => decodePublicArticle(doc('ar', 5, { pageType: 'child', isSectionHome: true })), /invalid approved article/);
  assert.throws(() => decodePublicArticle(doc('ar', 6, { isSectionHome: 'yes' })), /invalid approved article/);
});

test('bilingual pairs must agree on page type and section-home flag', () => {
  const ar = decodePublicArticle(doc('ar', 1, { pageType: 'main', isSectionHome: true }));
  const en = decodePublicArticle(doc('en', 2, { pageType: 'main', isSectionHome: true }));
  assert.ok(mergePair(ar, en));
  const mismatch = decodePublicArticle(doc('en', 2, { pageType: 'child', isSectionHome: false, parent: { id: 1, translationKey: 'main' } }));
  assert.equal(mergePair(ar, mismatch), null);
});

test('section helpers separate main pages, child pages and the section home', () => {
  const home = entry('home', { isSectionHome: true, pageType: 'main' });
  const main = entry('main', { pageType: 'main' });
  const child = entry('child', { pageType: 'child', parentKey: 'main' });
  const grandchild = entry('grandchild', { pageType: 'child', parentKey: 'child' });
  const other = entry('other', { section: 'regions', pageType: 'main' });
  const all = [home, main, child, grandchild, other];
  assert.equal(isMainPage(home), true);
  assert.equal(isMainPage(child), false);
  assert.equal(sectionHome(all, 'history'), home);
  assert.equal(sectionHome(all, 'regions'), undefined);
  assert.deepEqual(childPages(main, all).map(item => item.key), ['child']);
  assert.deepEqual(mainPages(all, 'history').map(item => item.key), ['main']);
  assert.deepEqual(sectionListing(all, 'history').map(item => item.key), ['home', 'main']);
});

type Hook = typeof validateStructureRelations;
const hookArgs = (
  data: Record<string, unknown>,
  originalDoc: Record<string, unknown> | undefined,
  docs: Record<string, { locale: string; parent?: number | null }>,
  count = 0,
) => ({
  data, originalDoc, operation: 'update', collection: {} as never, context: {},
  req: {
    user: { id: 1, collection: 'users', role: 'administrator' },
    payload: {
      findByID: async ({ id }: { id: string }) => {
        const found = docs[id];
        if (!found) throw new Error('Not Found');
        return found;
      },
      count: async () => ({ totalDocs: count }),
    },
  } as unknown as PayloadRequest,
}) as unknown as Parameters<Hook>[0];

test('page validation requires a parent for child pages and forbids parents on main pages', async () => {
  const docs = { 1: { locale: 'ar', parent: null }, 2: { locale: 'ar', parent: 1 } };
  await validateStructureRelations(hookArgs({ pageType: 'child', parent: 1 }, { id: 9, locale: 'ar', section: 'history' }, docs));
  await assert.rejects(Promise.resolve(validateStructureRelations(hookArgs({ pageType: 'child' }, { id: 9, locale: 'ar', section: 'history' }, docs))), /must belong/);
  await assert.rejects(Promise.resolve(validateStructureRelations(hookArgs({ pageType: 'main', parent: 1 }, { id: 9, locale: 'ar', section: 'history' }, docs))), /cannot have a parent/);
  await assert.rejects(Promise.resolve(validateStructureRelations(hookArgs({ pageType: 'invalid' }, { id: 9, locale: 'ar', section: 'history' }, docs))), /Invalid page type/);
});

test('legacy writes infer page type from the parent instead of failing', async () => {
  const docs = { 1: { locale: 'ar', parent: null } };
  const child = await validateStructureRelations(hookArgs({ parent: 1 }, { id: 9, locale: 'ar', section: 'history' }, docs));
  assert.equal(child.pageType, 'child');
  const main = await validateStructureRelations(hookArgs({}, { id: 9, locale: 'ar', section: 'history' }, docs));
  assert.equal(main.pageType, 'main');
});

test('only one section home per section and language is allowed', async () => {
  const docs = { 1: { locale: 'ar', parent: null } };
  await validateStructureRelations(hookArgs({ pageType: 'main', isSectionHome: true, section: 'history' }, { id: 9, locale: 'ar', section: 'history' }, docs, 0));
  await assert.rejects(Promise.resolve(validateStructureRelations(hookArgs({ pageType: 'main', isSectionHome: true, section: 'history' }, { id: 9, locale: 'ar', section: 'history' }, docs, 1))), /already has a home page/);
  await assert.rejects(Promise.resolve(validateStructureRelations(hookArgs({ pageType: 'child', isSectionHome: true, parent: 1, section: 'history' }, { id: 9, locale: 'ar', section: 'history' }, docs, 0))), /must be a main page/);
});

test('the page migration preserves existing rows and only adds page columns', async () => {
  const migration = await readFile('src/collections/migrations/20261203_120000_page_hierarchy.ts', 'utf8');
  const up = migration.slice(migration.indexOf('export async function up'), migration.indexOf('export async function down'));
  assert.match(up, /ADD COLUMN "page_type"/);
  assert.match(up, /ADD COLUMN "is_section_home"/);
  assert.match(up, /ADD COLUMN "version_page_type"/);
  assert.match(up, /ADD COLUMN "version_is_section_home"/);
  assert.match(up, /UPDATE "kingdom_cms"\."articles" SET "page_type" = 'child' WHERE "parent_id" IS NOT NULL/);
  assert.doesNotMatch(up, /DROP|DELETE|TRUNCATE|RENAME/i);
  const snapshot = JSON.parse(await readFile('src/collections/migrations/20261203_120000_page_hierarchy.json', 'utf8')) as {
    enums: Record<string, { values: string[] }>;
    tables: Record<string, { columns: Record<string, { type: string }> }>;
  };
  assert.deepEqual(snapshot.enums['kingdom_cms.enum_articles_page_type'].values, ['main', 'child']);
  assert.equal(snapshot.tables['kingdom_cms.articles'].columns.page_type.type, 'enum_articles_page_type');
  assert.equal(snapshot.tables['kingdom_cms._articles_v'].columns.version_page_type.type, 'enum__articles_v_version_page_type');
});