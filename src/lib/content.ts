import { cache } from 'react';
import { getCMSArticle, getCMSEntries } from './cms';
import { entries, type Entry, type EntrySummary } from './encyclopedia';

// Cached across requests; committed writes to public content expire it, so publishing and
// unpublishing are reflected on the next request (other writes within PUBLIC_CONTENT_TTL_SECONDS).
// A configured but unavailable database is an error, never a reason to show seed data.

/** Listing data for every page: titles, summaries, images, structure and SEO, never article text. */
export const getContent = cache(async (): Promise<{ entries: EntrySummary[]; preview: boolean }> => {
  const published = await getCMSEntries();
  return { entries: published ?? entries, preview: published === null };
});

/** The full bilingual article for one route, or null when it has no complete public pair. */
export const getArticle = cache(async (section: string, slug: string): Promise<Entry | null> => {
  const article = await getCMSArticle(section, slug);
  if (article !== undefined) return article;
  return entries.find(entry => entry.section === section && entry.slug === slug) ?? null;
});