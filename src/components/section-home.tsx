import Link from 'next/link';
import { ArticleText, PhotoCredit } from './encyclopedia';
import { PublicImage } from './public-image';
import { RichText } from './rich-text';
import { EntityList } from './structure';
import { PageLinkTree } from './page-links';
import { childPages, hubBlocks, mainPages, relatedEntries } from '../lib/structure';
import { entryPath, type Entry, type EntrySummary, type Locale } from '../lib/encyclopedia';

/** A section landing page: the chosen main page, its child pages, and links to the section's other main pages. */
export function SectionHome({ entry, entries, locale, sectionTitle }: { entry: Entry; entries: EntrySummary[]; locale: Locale; sectionTitle: string }) {
  const ar = locale === 'ar';
  const blocks = hubBlocks(entry, entries);
  const children = childPages(entry, entries);
  const otherPages = mainPages(entries, entry.section).filter(item => item.key !== entry.key);
  const related = relatedEntries(entry, entries).filter(item => item.key !== entry.key);
  const toc = [
    ...blocks.map(block => ({ id: block.id, label: block.heading[locale] })),
    ...(children.length ? [{ id: 'child-pages', label: ar ? 'الصفحات الفرعية' : 'Subpages' }] : []),
    ...(otherPages.length ? [{ id: 'section-pages', label: ar ? 'صفحات رئيسية في هذا القسم' : 'Main pages in this section' }] : []),
    ...(related.length ? [{ id: 'related-pages', label: ar ? 'صفحات مرتبطة' : 'Related pages' }] : []),
  ];
  return <>
    <div className="page-hero"><div className="container article-header">
      <nav className="breadcrumbs" aria-label={ar ? 'مسار التنقل' : 'Breadcrumb'}><Link href={`/${locale}`}>{ar ? 'الرئيسية' : 'Home'}</Link><span>/</span><span>{sectionTitle}</span></nav>
      <p className="eyebrow">{entry.category[locale]}</p>
      <h1 className="page-heading">{entry.title[locale]}</h1>
      <p className="page-intro">{entry.summary[locale]}</p>
    </div></div>
    <div className="container section article-shell">
      <aside className="article-aside"><nav className="toc" aria-label={ar ? 'في هذه الصفحة' : 'On this page'}><h2>{ar ? 'في هذه الصفحة' : 'On this page'}</h2>{toc.map(item => <a href={`#${item.id}`} key={item.id}>{item.label}</a>)}</nav></aside>
      <article className="article-main">
        <figure><div className="article-cover"><PublicImage src={entry.image} alt={entry.imageAlt[locale]} fill loading="eager" fetchPriority="high" sizes="(max-width: 800px) 100vw, 75vw" /></div><figcaption className="article-caption"><PhotoCredit image={entry.image} locale={locale} credit={entry.imageCredit} />{entry.imageCredit && <span>{entry.imageAlt[locale]}</span>}</figcaption></figure>
        <div className="article-content">
          {blocks.map(block => {
            const part = block.bodyIndex !== undefined ? entry.body[block.bodyIndex] : undefined;
            const rich = part?.content?.[locale];
            return <section className={`article-section${block.auto ? ' article-section-auto' : ''}`} id={block.id} key={block.id}><h2>{block.heading[locale]}</h2>
              {part && (rich ? <div className="rich-text"><RichText nodes={rich} locale={locale} sourceCount={entry.sources.length} /></div> : <ArticleText text={part.text[locale]} sourceCount={entry.sources.length} locale={locale} />)}
              {block.auto && <EntityList entries={block.auto.entries} locale={locale} kind={block.auto.kind} />}
            </section>;
          })}
          {children.length > 0 && <section className="article-section" id="child-pages"><h2>{ar ? 'الصفحات الفرعية' : 'Subpages'}</h2><PageLinkTree pages={children} entries={entries} locale={locale} /></section>}
          {otherPages.length > 0 && <section className="article-section" id="section-pages"><h2>{ar ? 'صفحات رئيسية في هذا القسم' : 'Main pages in this section'}</h2><PageLinkTree pages={otherPages} entries={entries} locale={locale} /></section>}
          {related.length > 0 && <section className="article-section" id="related-pages"><h2>{ar ? 'صفحات مرتبطة' : 'Related pages'}</h2><EntityList entries={related} locale={locale} kind="topics" /></section>}
          <section className="article-section" id="sources"><h2>{ar ? 'المصادر والمراجع' : 'Sources & references'}</h2>{entry.sources.length ? <ol className="source-list">{entry.sources.map((source, index) => <li key={index} id={`source-${index + 1}`}><a href={source.url} target="_blank" rel="noreferrer">{source.title[locale]}</a></li>)}</ol> : <p>{ar ? 'لا توجد مصادر مسجلة.' : 'No sources recorded.'}</p>}</section>
        </div>
      </article>
    </div>
  </>;
}

/** Small helper used by section pages to link back to the section home. */
export function sectionHomePath(entry: EntrySummary, locale: Locale): string {
  return entryPath(entry, locale);
}