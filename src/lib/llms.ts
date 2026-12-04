import { entryPath, type EntrySummary } from './encyclopedia';
import { indexableEntry } from './article-metadata';
import { brand, intro, publicNavigation, siteUrl } from './site';

/** Single-line Markdown text: no line breaks or link brackets from CMS titles/summaries. */
const inline = (text: string, max = 220) => {
  const value = text.replace(/\s+/g, ' ').replace(/[[\]]/g, '').trim();
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
};
const link = (label: string, path: string) => `[${inline(label, 120)}](${siteUrl}${path})`;

/** /llms.txt (llmstxt.org): a curated Markdown map of the encyclopedia for AI assistants, limited to indexable translations. */
export function llmsText(entries: EntrySummary[], sections: readonly { slug: string; name: { ar: string; en: string } }[]): string {
  const groups = publicNavigation(sections).map(section => ({
    section,
    entries: entries.filter(entry => (['people', 'rulers'].includes(entry.section) ? 'notable-figures' : entry.section) === section.path
      && (indexableEntry(entry, 'ar') || indexableEntry(entry, 'en'))),
  })).filter(group => group.entries.length);
  const lines = [
    `# ${brand.en} | ${brand.ar}`,
    '',
    `> ${intro.en}`,
    `> ${intro.ar}`,
    '',
    'A bilingual (Arabic and English) encyclopedia of Saudi Arabia. Every article is published in both languages after editorial review and lists its sources at the end; Arabic is the primary edition. Article URLs follow /ar/{section}/{slug} and /en/{section}/{slug}.',
    '',
    '## About the encyclopedia',
    '',
    `- ${link('About / عن الموسوعة', '/en/about')}: purpose and scope`,
    `- ${link('Editorial policy & sources / سياسة التحرير والمصادر', '/en/editorial-policy')}: review workflow, sourcing and corrections`,
    `- ${link('Image credits & licenses / حقوق الصور', '/en/credits')}`,
    `- ${link('Sitemap', '/sitemap.xml')}: every indexable page with its language alternates`,
    '',
    ...groups.flatMap(({ section, entries: items }) => [
      `## ${inline(section.en, 80)} | ${inline(section.ar, 80)}`,
      '',
      `- ${link(`${section.en} / ${section.ar}`, `/en/${section.path}`)}: section index`,
      ...items.map(entry => {
        const ar = indexableEntry(entry, 'ar') ? link(entry.title.ar, entryPath(entry, 'ar')) : '';
        const en = indexableEntry(entry, 'en') ? link(entry.title.en, entryPath(entry, 'en')) : '';
        return `- ${[ar, en].filter(Boolean).join(' · ')}: ${inline(entry.summary.en || entry.summary.ar)}`;
      }),
      '',
    ]),
  ];
  return `${lines.join('\n').trimEnd()}\n`;
}
