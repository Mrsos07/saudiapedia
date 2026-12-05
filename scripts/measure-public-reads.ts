// Measures the SQL issued by public CMS reads on a disposable, isolated database only.
//   node --import tsx scripts/measure-public-reads.ts seed      synthetic published pairs (adapter writes, no accounts)
//   node --import tsx scripts/measure-public-reads.ts measure   one cold listing fill + cold article reads
// Refuses any DATABASE_URL other than 127.0.0.1:55433 (see docs/verification.md). Never point it at Supabase.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { getPayload, type Payload, type SanitizedConfig } from 'payload';

const url = process.env.DATABASE_URL ?? '';
if (!/@127\.0\.0\.1:55433\//.test(url)) throw new Error('Refusing to run: DATABASE_URL is not the disposable measurement database (127.0.0.1:55433).');

const PAIRS = Number(process.env.MEASURE_PAIRS ?? 63);
const ARTICLE_READS = Number(process.env.MEASURE_ARTICLES ?? 10);
type Stats = { queries: number; rows: number; bytes: number; counts: number; statements: Map<string, { calls: number; rows: number; bytes: number }> };

const require = createRequire(import.meta.url);
const pg = require(require.resolve('pg', { paths: [require.resolve('@payloadcms/db-postgres')] })) as { Client: { prototype: { query: (...args: unknown[]) => Promise<unknown> } } };

/** Counts every statement, returned row and (JSON) result size at the pg client, below Payload and Drizzle. */
function instrument(): Stats {
  const stats: Stats = { queries: 0, rows: 0, bytes: 0, counts: 0, statements: new Map() };
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = async function (this: unknown, ...args: unknown[]) {
    const result = await original.apply(this, args) as { rows?: unknown[] } | undefined;
    const config = args[0] as string | { text?: string };
    const text = (typeof config === 'string' ? config : config?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text || /^(BEGIN|COMMIT|ROLLBACK|SET|SELECT 1)\b/i.test(text)) return result;
    const rows = result?.rows?.length ?? 0;
    const bytes = Buffer.byteLength(JSON.stringify(result?.rows ?? []));
    stats.queries += 1; stats.rows += rows; stats.bytes += bytes;
    if (/count\(/i.test(text)) stats.counts += 1;
    const key = text.slice(0, 140);
    const entry = stats.statements.get(key) ?? { calls: 0, rows: 0, bytes: 0 };
    entry.calls += 1; entry.rows += rows; entry.bytes += bytes;
    stats.statements.set(key, entry);
    return result;
  };
  return stats;
}

const lexical = (words: string) => ({ root: { type: 'root', version: 1, direction: 'rtl', format: '', indent: 0, children: [
  { type: 'paragraph', version: 1, direction: 'rtl', format: '', indent: 0, textFormat: 0, children: [{ type: 'text', version: 1, text: words, format: 0, mode: 'normal', style: '', detail: 0 }] },
] } });
const paragraph = (locale: string, index: number) => `${locale === 'ar' ? 'نص تجريبي' : 'Synthetic text'} ${index} `.repeat(60).trim() + ' [1]';

async function seed(payload: Payload) {
  const existing = await payload.db.count({ collection: 'articles', where: {} } as never);
  if ((existing as { totalDocs: number }).totalDocs > 0) { console.log('Already seeded.'); return; }
  for (const slug of ['history', 'regions', 'people', 'heritage']) {
    await payload.db.create({ collection: 'sections', data: { slug, nameAr: `قسم ${slug}`, nameEn: `Section ${slug}`, order: 0 } } as never);
  }
  const category = await payload.db.create({ collection: 'categories', data: { section: 'regions', nameAr: 'منطقة', nameEn: 'Region' } } as never) as { id: number };
  const media = await payload.db.create({ collection: 'media', data: {
    alt: 'Synthetic', attribution: 'Synthetic attribution', license: 'CC BY 4.0', published: true,
    filename: 'synthetic.webp', url: '/api/media/file/synthetic.webp', mimeType: 'image/webp', filesize: 1000, width: 800, height: 600,
  } } as never) as { id: number };
  const ids: Record<'ar' | 'en', number[]> = { ar: [], en: [] };
  for (let index = 0; index < PAIRS; index += 1) {
    const section = ['history', 'regions', 'people', 'heritage'][index % 4];
    for (const locale of ['ar', 'en'] as const) {
      const doc = await payload.db.create({ collection: 'articles', data: {
        locale, translationKey: `measure-${index}`, section, slug: `topic-${index}`, title: `${locale} title ${index}`,
        summary: `${locale} summary ${index} `.repeat(6), category: `${locale} category`, _status: 'published', reviewStatus: 'approved',
        pageType: index % 5 === 4 ? 'child' : 'main', isSectionHome: false, entityType: section === 'regions' ? 'region' : 'topic',
        image: index % 2 ? media.id : null, imageAlt: index % 2 ? `${locale} alt` : null, categoryRef: section === 'regions' ? category.id : null,
        parent: index % 5 === 4 ? ids[locale][index - 1] : null, related: ids[locale].slice(-3),
        // The adapter does not generate array row IDs (Payload's operation layer normally does).
        facts: Array.from({ length: 5 }, (_, row) => ({ id: randomUUID(), label: `${locale} label ${row}`, value: `${locale} value ${row}` })),
        body: Array.from({ length: 5 }, (_, row) => ({ id: randomUUID(), heading: `${locale} heading ${row}`, role: 'overview', text: paragraph(locale, row), content: lexical(paragraph(locale, row)) })),
        sources: Array.from({ length: 4 }, (_, row) => ({ id: randomUUID(), title: `${locale} source ${row}`, url: `https://example.org/source-${index}-${row}` })),
        seoTitle: `${locale} seo ${index}`, seoDescription: `${locale} description ${index}`, noIndex: false,
      } } as never) as { id: number };
      ids[locale].push(doc.id);
    }
  }
  console.log(`Seeded ${PAIRS} published pairs (${PAIRS * 2} documents).`);
}

async function measure(payload: Payload, root: string) {
  const cms = await import(new URL(`file:///${root.replace(/\\/g, '/')}/src/lib/cms.ts`).href) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const stats = instrument();
  const report = (label: string) => {
    const top = [...stats.statements.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 6)
      .map(([text, value]) => `    ${value.calls}× rows=${value.rows} bytes=${value.bytes}  ${text}`);
    console.log(`${label}: queries=${stats.queries} rows=${stats.rows} bytes=${stats.bytes} countQueries=${stats.counts}\n${top.join('\n')}`);
    stats.queries = stats.rows = stats.bytes = stats.counts = 0; stats.statements.clear();
  };
  if (cms.readCMSSummaries) {
    const list = await cms.readCMSSummaries(payload) as unknown[];
    report(`after  listing fill (${list.length} pairs, ${Buffer.byteLength(JSON.stringify(list))} bytes cached)`);
    const routes = (list as { section: string; slug: string }[]).slice(0, ARTICLE_READS);
    for (const route of routes) await cms.readCMSArticle(payload, route.section, route.slug);
    report(`after  ${routes.length} cold article reads`);
  } else {
    const list = await cms.readCMSEntries(payload) as unknown[];
    report(`before listing fill (${list.length} pairs, ${Buffer.byteLength(JSON.stringify(list))} bytes cached); articles were served from it`);
  }
}

const [command] = process.argv.slice(2);
const root = process.env.MEASURE_ROOT ?? process.cwd();
const { default: config } = await import(new URL(`file:///${root.replace(/\\/g, '/')}/src/payload.config.ts`).href) as { default: Promise<SanitizedConfig> };
const payload = await getPayload({ config });
try {
  if (command === 'seed') await seed(payload);
  else if (command === 'measure') await measure(payload, root);
  else throw new Error('Use seed or measure.');
} finally {
  await payload.destroy();
}
// Payload leaves timers and pools open after destroy(); end the one-off run explicitly.
process.exit(0);
