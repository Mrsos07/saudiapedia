import type { Payload, Where } from 'payload';
import { CONTEXTUAL_IMAGE, type ArticleSEO, type Entry, type EntrySummary, type ImageCredit } from './encyclopedia';
import {
  articleSelect, decodePublicArticle, decodePublicSummary, groupPublicArticles, matchingPublicPair, matchingPublicSummaryPair,
  publicPopulate, summarySelect, type PublicArticle, type PublicArticleSummary,
} from '../collections/public-articles';
import { publishedArticleWhere } from '../collections/access';
import { publicCache, publicCacheFor } from './public-cache';

/** Does not import Payload at runtime, initialize adapters, or expose secret values. */
export function cmsConfigured(): boolean {
  const databaseURL = process.env.DATABASE_URL?.trim();
  const secret = process.env.PAYLOAD_SECRET?.trim();
  if (!databaseURL && !secret) {
    if (process.env.CMS_REQUIRED === 'true') throw new Error('CMS is required for this deployment.');
    return false;
  }
  if (!databaseURL || !secret) {
    throw new Error('Incomplete CMS configuration. Set both DATABASE_URL and PAYLOAD_SECRET, or leave both empty; see docs/cms.md.');
  }
  if (secret.length < 32) throw new Error('PAYLOAD_SECRET must contain at least 32 random characters.');
  return true;
}

const localized = (ar: string, en: string) => ({ ar, en });

function approvedImage(article: PublicArticleSummary): string | null {
  const image = article.image;
  if (!image || typeof image !== 'object' || image.published !== true || !image.url) return null;
  try {
    const origin = new URL(process.env.CMS_SERVER_URL || 'http://localhost:3000').origin;
    const url = new URL(image.url, origin);
    // No direct storage URLs, credentials, query tokens, fragments or redirects.
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin
      || url.username || url.password || url.search || url.hash
      || !/^\/api\/media\/file\/[^/]+$/.test(url.pathname)) return null;
    return url.pathname;
  } catch {
    return null;
  }
}

function imageCredit(article: PublicArticleSummary): ImageCredit | undefined {
  if (!approvedImage(article) || !article.image || typeof article.image !== 'object') return undefined;
  const attribution = article.image.attribution?.trim() || undefined;
  const license = article.image.license?.trim() || undefined;
  return attribution || license ? { attribution, license } : undefined;
}

function articleSEO(article: PublicArticleSummary): ArticleSEO {
  return {
    seoTitle: article.seoTitle, seoDescription: article.seoDescription,
    canonicalURL: article.canonicalURL, noIndex: article.noIndex,
  };
}

/** Full article pair (article pages): requires aligned facts, body and sources. */
export function mergePair(ar: PublicArticle, en: PublicArticle): Entry | null {
  if (!matchingPublicPair(ar, en)) return null;
  const summary = mergeSummaryPair(ar, en);
  if (!summary) return null;
  return {
    ...summary,
    facts: ar.facts.map((fact, index) => ({
      label: localized(fact.label, en.facts[index].label),
      value: localized(fact.value, en.facts[index].value),
    })),
    body: ar.body.map((section, index) => {
      const other = en.body[index];
      const content = { ...(section.content ? { ar: section.content } : {}), ...(other.content ? { en: other.content } : {}) };
      return {
        heading: localized(section.heading, other.heading),
        text: localized(section.text, other.text),
        ...(section.role ? { role: section.role } : {}),
        ...(content.ar || content.en ? { content } : {}),
      };
    }),
    sources: ar.sources.map((source, index) => ({ title: localized(source.title, en.sources[index].title), url: source.url })),
  };
}

/** Listing pair. The read-access rule already admits only pairs whose text, facts and sources align. */
export function mergeSummaryPair(ar: PublicArticleSummary, en: PublicArticleSummary): EntrySummary | null {
  if (!matchingPublicSummaryPair(ar, en)) return null;
  const arImage = approvedImage(ar);
  const enImage = approvedImage(en);
  if (arImage !== enImage) return null;
  const image = arImage && ar.imageAlt?.trim() && en.imageAlt?.trim() ? arImage : null;
  const credit = image ? imageCredit(ar) : undefined;
  const enCredit = image ? imageCredit(en) : undefined;
  // The shared asset must have a consistent public credit snapshot in both reads.
  if (credit?.attribution !== enCredit?.attribution || credit?.license !== enCredit?.license) return null;

  const created = [ar.createdAt, en.createdAt].filter((value): value is string => Boolean(value)).sort();
  const updated = [ar.updatedAt, en.updatedAt].filter((value): value is string => Boolean(value)).sort();
  // Structure is optional: a translation mismatch drops the link instead of hiding the pair or failing the site.
  const entityType = ar.entityType === en.entityType ? ar.entityType : undefined;
  const siteType = entityType === 'site' && ar.siteType === en.siteType ? ar.siteType : undefined;
  const parentKey = ar.parentKey && ar.parentKey === en.parentKey ? ar.parentKey : undefined;
  const relatedKeys = (ar.relatedKeys ?? []).filter(key => en.relatedKeys?.includes(key));
  return {
    ...(created.length ? { datePublished: created[0] } : {}),
    ...(updated.length ? { dateModified: updated[updated.length - 1] } : {}),
    key: ar.translationKey,
    ...(entityType ? { entityType } : {}), ...(siteType ? { siteType } : {}),
    pageType: ar.pageType, isSectionHome: ar.isSectionHome,
    ...(parentKey ? { parentKey } : {}), ...(relatedKeys.length ? { relatedKeys } : {}),
    section: ar.section,
    slug: ar.slug,
    title: localized(ar.title, en.title),
    summary: localized(ar.summary, en.summary),
    category: ar.subsection && en.subsection?.id === ar.subsection.id
      ? localized(ar.subsection.ar, ar.subsection.en) : localized(ar.category, en.category),
    period: ar.period || undefined,
    kind: ar.kind || undefined,
    featured: Boolean(ar.featured && en.featured),
    image: image || CONTEXTUAL_IMAGE,
    imageCredit: credit,
    seo: { ar: articleSEO(ar), en: articleSEO(en) },
    imageAlt: image ? localized(ar.imageAlt!, en.imageAlt!) : localized(
      'عمارة طينية في الدرعية، صورة سياقية وليست صورة لموضوع المقال',
      'Earthen architecture in Diriyah, a contextual photograph, not an image of the article subject',
    ),
    status: 'published',
  };
}

/** Injectable Local API boundary for database-free tests; never changes access flags. */
export type CMSReader = {
  find: (options: Parameters<Payload['find']>[0]) => Promise<{ docs: unknown[] }>;
};

/** Page size of public reads. Pages are read without `pagination` so Payload issues no COUNT(*) per page. */
export const PUBLIC_PAGE_SIZE = 100;

const inconsistent = (): never => {
  throw new Error('CMS returned inconsistent bilingual articles. Editorial data repair is required.');
};

/** Anonymous, published-only Local API read; the access rule still admits only complete bilingual pairs. */
function publicArticleQuery(where: Where, select: typeof summarySelect | typeof articleSelect, page: number, limit: number, req: object) {
  return {
    collection: 'articles', overrideAccess: false, user: null, draft: false, depth: 1,
    select, populate: publicPopulate, pagination: false, limit, page, sort: 'id',
    where: { and: [publishedArticleWhere, where] },
    // One request object per public read: Payload reuses it for every page and relationship population,
    // so the pair access check (readPairedArticles) and populated lookups run once per read, not per batch.
    req,
  } as unknown as Parameters<CMSReader['find']>[0];
}

/** Listing read: every published pair without text, facts or sources (homepage, sections, search, navigation, sitemap, llms.txt). */
export async function readCMSSummaries(payload: CMSReader): Promise<EntrySummary[]> {
  const articles: PublicArticleSummary[] = [];
  const req = {};
  for (let page = 1; ; page += 1) {
    const { docs } = await payload.find(publicArticleQuery({}, summarySelect, page, PUBLIC_PAGE_SIZE, req));
    for (const doc of docs) articles.push(decodePublicSummary(doc));
    // A full page may be followed by more; a short page is the last one.
    if (docs.length < PUBLIC_PAGE_SIZE) break;
  }
  const routeKeys = new Map<string, string>();
  for (const article of articles) {
    const route = `${article.section}/${article.slug}`;
    const key = routeKeys.get(route);
    if (key !== undefined && key !== article.translationKey) inconsistent();
    routeKeys.set(route, article.translationKey);
  }
  const entries: EntrySummary[] = [];
  const canonical = new Set<string>();
  for (const pair of groupPublicArticles(articles).values()) {
    // An unpublish between pages can remove a counterpart. Never serve the orphan.
    if (pair.length === 1) continue;
    const ar = pair.find((article) => article.locale === 'ar');
    const en = pair.find((article) => article.locale === 'en');
    const merged = pair.length === 2 && ar && en ? mergeSummaryPair(ar, en) : null;
    if (!merged || canonical.has(`${merged.section}/${merged.slug}`)) inconsistent();
    canonical.add(`${merged!.section}/${merged!.slug}`);
    entries.push(merged!);
  }
  return entries;
}

/** Article read: one bilingual pair by route (both translations share section and slug), with text, facts and sources.
 * Null when the route has no complete public pair, e.g. a translation is missing or unpublished. */
export async function readCMSArticle(payload: CMSReader, section: string, slug: string): Promise<Entry | null> {
  const { docs } = await payload.find(publicArticleQuery(
    { and: [{ section: { equals: section } }, { slug: { equals: slug } }] }, articleSelect, 1, 3, {},
  ));
  if (!docs.length) return null;
  const articles = docs.map(decodePublicArticle);
  const ar = articles.filter((article) => article.locale === 'ar');
  const en = articles.filter((article) => article.locale === 'en');
  // An unpublish between the access check and the read can leave one translation. Never serve it.
  if (ar.length + en.length === 1) return null;
  if (ar.length !== 1 || en.length !== 1) inconsistent();
  return mergePair(ar[0], en[0]) ?? inconsistent();
}

async function localPayload(): Promise<CMSReader> {
  const [{ getPayload }, { default: config }] = await Promise.all([import('payload'), import('../payload.config')]);
  return getPayload({ config });
}

const readPublishedSummaries = publicCache(async () => readCMSSummaries(await localPayload()), 'cms-summaries:v1');
const readPublishedArticle = publicCacheFor(
  async (route: string) => { const [section, slug] = route.split('/'); return readCMSArticle(await localPayload(), section, slug); },
  'cms-article:v1',
);

/** Public-only listing data, cached across requests until a public content change. Null means fully unconfigured, never failure. */
export async function getCMSEntries(): Promise<EntrySummary[] | null> {
  if (!cmsConfigured()) return null;
  return readPublishedSummaries();
}

/** One public article pair, cached per route like the listing. Only routes present in the (cached) listing reach the
 * database, so unknown URLs cost no query and cannot grow the cache. */
export async function getCMSArticle(section: string, slug: string): Promise<Entry | null | undefined> {
  if (!cmsConfigured()) return undefined;
  const summaries = await readPublishedSummaries();
  if (!summaries.some((entry) => entry.section === section && entry.slug === slug)) return null;
  return readPublishedArticle(`${section}/${slug}`);
}