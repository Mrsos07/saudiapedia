import type { ArticleSEO, Entry, ImageCredit } from '../lib/encyclopedia';
import { safeCanonicalURL } from '../lib/article-metadata';
import { richTextPlain, sanitizeRichText, type RichNode } from '../lib/rich-text';
import { nonEmpty, validHTTPURL } from './access';
import { bodyRoles, entityTypes, pageTypes, siteTypes } from './structure-relations';

export type EntityType = (typeof entityTypes)[number];
export type SiteType = (typeof siteTypes)[number];
export type BodyRole = (typeof bodyRoles)[number];
export type PageType = (typeof pageTypes)[number];
const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined =>
  typeof value === 'string' && (values as readonly string[]).includes(value) ? value as T : undefined;
/** A populated relationship exposes its translation key; a bare ID means the target is not public. */
const populatedKey = (value: unknown): string | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && nonEmpty((value as { translationKey?: unknown }).translationKey)
    ? (value as { translationKey: string }).translationKey : undefined;

type ID = number | string;
type Image = ID | ({ id: ID; published?: boolean; url?: string | null } & ImageCredit) | null;
export type PublicArticle = ArticleSEO & {
  id: ID;
  locale: 'ar' | 'en';
  translationKey: string;
  section: Entry['section'];
  slug: string;
  title: string;
  summary: string;
  category: string;
  period: string | null;
  kind: 'ruler' | 'notable' | null;
  featured: boolean;
  image: Image;
  imageAlt: string | null;
  facts: { label: string; value: string }[];
  body: { heading: string; text: string; role?: BodyRole; content?: RichNode[] }[];
  sources: { title: string; url: string }[];
  createdAt?: string;
  updatedAt?: string;
  entityType?: EntityType;
  siteType?: SiteType;
  /** Page hierarchy: main pages stand alone in a section; child pages belong to a main page. */
  pageType: PageType;
  isSectionHome: boolean;
  /** Translation keys of publicly readable targets only; unpublished targets are never populated. */
  parentKey?: string;
  relatedKeys?: string[];
  /** Linked subsection (Categories) of the same section, when populated; its names replace the plain category text. */
  subsection?: { id: ID; ar: string; en: string };
};

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is ID => nonEmpty(value) || (typeof value === 'number' && Number.isSafeInteger(value));
const optionalText = (value: unknown): value is string | null | undefined => value == null || typeof value === 'string';
/** Dates only feed public SEO metadata; a malformed timestamp is omitted rather than failing the site. */
const timestamp = (value: unknown): string | undefined => {
  if (typeof value !== 'string' && !(value instanceof Date)) return undefined;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
};

function invalid(): never {
  // Never echo a malformed document, URL, or credential into an error response.
  throw new Error('CMS returned an invalid approved article. Editorial data repair is required.');
}

/** Listing projection: everything except the article text, facts and sources. */
export type PublicArticleSummary = Omit<PublicArticle, 'facts' | 'body' | 'sources'>;

/** Fields read for listings, navigation, search, sitemap and llms.txt (Payload `select`). */
export const summarySelect = {
  id: true, _status: true, reviewStatus: true, locale: true, translationKey: true, section: true, slug: true,
  title: true, summary: true, category: true, period: true, kind: true, featured: true, image: true, imageAlt: true,
  seoTitle: true, seoDescription: true, canonicalURL: true, noIndex: true, createdAt: true, updatedAt: true,
  entityType: true, siteType: true, pageType: true, isSectionHome: true, parent: true, related: true, categoryRef: true,
} as const;
/** Article pages additionally read the text, facts and sources of one bilingual pair. */
export const articleSelect = { ...summarySelect, facts: true, body: true, sources: true } as const;
/** Populated relationships carry only what public decoding reads. */
export const publicPopulate = {
  articles: { section: true, slug: true, translationKey: true },
  categories: { nameAr: true, nameEn: true, section: true },
  media: { published: true, url: true, filename: true, attribution: true, license: true },
} as const;

/** Validate untrusted adapter/Local API data before reading arrays or merging locales. */
export function decodePublicArticle(value: unknown): PublicArticle {
  const summary = decodePublicSummary(value);
  if (!record(value)) return invalid();
  const facts: PublicArticle['facts'] = [];
  if (value.facts != null) {
    if (!Array.isArray(value.facts)) return invalid();
    for (const row of value.facts) {
      if (!record(row) || !nonEmpty(row.label) || !nonEmpty(row.value)) return invalid();
      facts.push({ label: row.label, value: row.value });
    }
  }
  if (!Array.isArray(value.body) || !value.body.length || !Array.isArray(value.sources) || !value.sources.length) return invalid();
  const body: PublicArticle['body'] = [];
  const sources: PublicArticle['sources'] = [];
  for (const row of value.body) {
    if (!record(row) || !nonEmpty(row.heading) || !optionalText(row.text)) return invalid();
    const content = sanitizeRichText(row.content);
    const text = row.text ?? '';
    if (!nonEmpty(text) && !richTextPlain(content)) return invalid();
    const role = oneOf(bodyRoles, row.role);
    body.push({ heading: row.heading, text, ...(role ? { role } : {}), ...(content ? { content } : {}) });
  }
  for (const row of value.sources) {
    if (!record(row) || !nonEmpty(row.title) || typeof row.url !== 'string' || !validHTTPURL(row.url)) return invalid();
    sources.push({ title: row.title, url: row.url });
  }
  return { ...summary, facts, body, sources };
}

/** Same validation as decodePublicArticle for every field a listing reads; text, facts and sources are not read. */
export function decodePublicSummary(value: unknown): PublicArticleSummary {
  if (!record(value)) return invalid();
  const { locale, section, kind, image } = value;
  if (!id(value.id) || value._status !== 'published' || value.reviewStatus !== 'approved'
    || (locale !== 'ar' && locale !== 'en')
    || !nonEmpty(section) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(section)
    || !nonEmpty(value.translationKey) || value.translationKey.length > 160
    || !nonEmpty(value.slug) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.slug)
    || !nonEmpty(value.title) || !nonEmpty(value.summary) || !nonEmpty(value.category)
    || !optionalText(value.period) || !optionalText(value.imageAlt)
    || !optionalText(value.seoTitle) || !optionalText(value.seoDescription) || !optionalText(value.canonicalURL)
    || (value.noIndex != null && typeof value.noIndex !== 'boolean')
    || (kind != null && kind !== 'ruler' && kind !== 'notable')
    || (value.featured != null && typeof value.featured !== 'boolean')) return invalid();

  let decodedImage: Image = null;
  if (image != null) {
    if (id(image)) decodedImage = image;
    else if (record(image) && id(image.id) && optionalText(image.url)
      && (image.published === undefined || typeof image.published === 'boolean')) {
      decodedImage = { id: image.id, published: image.published, url: image.url };
      // Private/unpopulated media never contribute attribution or licensing data.
      if (image.published === true) {
        if (!optionalText(image.attribution) || !optionalText(image.license)) return invalid();
        decodedImage.attribution = image.attribution?.trim() || undefined;
        decodedImage.license = image.license?.trim() || undefined;
      }
    } else return invalid();
  }
  const createdAt = timestamp(value.createdAt);
  const updatedAt = timestamp(value.updatedAt);
  const entityType = oneOf(entityTypes, value.entityType);
  const siteType = entityType === 'site' ? oneOf(siteTypes, value.siteType) : undefined;
  // Legacy documents predate the page model and are main pages by default.
  const pageType = oneOf(pageTypes, value.pageType) ?? 'main';
  if (value.pageType !== undefined && !oneOf(pageTypes, value.pageType)) return invalid();
  if (value.isSectionHome !== undefined && typeof value.isSectionHome !== 'boolean') return invalid();
  const isSectionHome = value.isSectionHome === true;
  if (isSectionHome && pageType !== 'main') return invalid();
  const parentKey = populatedKey(value.parent);
  const relatedKeys = Array.isArray(value.related) ? [...new Set(value.related.map(populatedKey).filter((key): key is string => Boolean(key)))] : [];
  // Unpopulated IDs, foreign-section or malformed categories fall back to the article's own category text.
  const ref = value.categoryRef;
  const subsection = record(ref) && id(ref.id) && ref.section === section && nonEmpty(ref.nameAr) && nonEmpty(ref.nameEn)
    ? { id: ref.id, ar: ref.nameAr.trim(), en: ref.nameEn.trim() } : undefined;
  return {
    ...(createdAt ? { createdAt } : {}), ...(updatedAt ? { updatedAt } : {}),
    ...(subsection ? { subsection } : {}),
    ...(entityType ? { entityType } : {}), ...(siteType ? { siteType } : {}),
    pageType, isSectionHome,
    ...(parentKey ? { parentKey } : {}), ...(relatedKeys.length ? { relatedKeys } : {}),
    id: value.id, locale, section, kind: kind ?? null, image: decodedImage,
    translationKey: value.translationKey, slug: value.slug, title: value.title,
    summary: value.summary, category: value.category, period: value.period || null,
    imageAlt: value.imageAlt || null, featured: value.featured === true,
    seoTitle: value.seoTitle?.trim() || undefined,
    seoDescription: value.seoDescription?.trim() || undefined,
    canonicalURL: safeCanonicalURL(value.canonicalURL), noIndex: value.noIndex === true,
  };
}

const imageID = (image: Image) => image !== null && typeof image === 'object' ? image.id : image;

/** Pair identity for listings. Article pages additionally require matchingPublicPair (aligned text, facts and sources). */
export function matchingPublicSummaryPair(ar: PublicArticleSummary, en: PublicArticleSummary): boolean {
  return ar.locale === 'ar' && en.locale === 'en' && ar.id !== en.id
    && ar.translationKey === en.translationKey && ar.section === en.section && ar.slug === en.slug
    && ar.period === en.period && ar.kind === en.kind && imageID(ar.image) === imageID(en.image)
    && ar.pageType === en.pageType && ar.isSectionHome === en.isSectionHome;
}

export function matchingPublicPair(ar: PublicArticle, en: PublicArticle): boolean {
  return matchingPublicSummaryPair(ar, en)
    && ar.facts.length === en.facts.length && ar.body.length === en.body.length
    && ar.sources.length === en.sources.length
    && ar.sources.every((source, index) => source.url === en.sources[index].url);
}

/** Arrays retain duplicates so corrupt identities cannot silently overwrite a locale. */
export function groupPublicArticles<T extends PublicArticleSummary>(articles: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const article of articles) {
    const group = groups.get(article.translationKey) ?? [];
    group.push(article);
    groups.set(article.translationKey, group);
  }
  return groups;
}