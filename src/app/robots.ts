import type { MetadataRoute } from 'next';
import { cmsConfigured } from '@/lib/cms';
import { siteUrl } from '@/lib/site';

export const dynamic = 'force-dynamic';
export default function robots(): MetadataRoute.Robots {
  const indexable = process.env.SITE_INDEXABLE === 'true' && cmsConfigured();
  // `/api/media/` serves only publicly released article images (private media returns 403), so image
  // search may crawl it; the more specific Allow wins over `Disallow: /api` for crawlers that follow RFC 9309.
  return { rules: { userAgent: '*', ...(indexable ? { allow: ['/', '/api/media/'], disallow: ['/admin', '/api', '/ar/search', '/en/search'] } : { disallow: '/' }) }, ...(indexable ? { sitemap: `${siteUrl}/sitemap.xml` } : {}) };
}