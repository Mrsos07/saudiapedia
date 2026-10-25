import { getContent } from '@/lib/content';
import { getSections } from '@/lib/sections';
import { llmsText } from '@/lib/llms';

export const dynamic = 'force-dynamic';

/** Same gate as the sitemap: nothing is listed until the site is indexable and the CMS is live. */
export async function GET() {
  if (process.env.SITE_INDEXABLE !== 'true') return new Response('Not found', { status: 404 });
  const [{ entries, preview }, { sections, preview: sectionsPreview }] = await Promise.all([getContent(), getSections()]);
  if (preview || sectionsPreview) return new Response('Not found', { status: 404 });
  return new Response(llmsText(entries, sections), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' },
  });
}
