import Link from 'next/link';
import { entryPath, type EntrySummary, type Locale } from '../lib/encyclopedia';
import { childPages } from '../lib/structure';
import { Arrow } from './encyclopedia';

/** Nested main-page → child-page links used on section landing pages. */
export function PageLinkTree({ pages, entries, locale }: { pages: EntrySummary[]; entries: EntrySummary[]; locale: Locale }) {
  if (!pages.length) return null;
  return <ul className="page-link-tree">{pages.map(page => {
    const children = childPages(page, entries);
    return <li key={page.key ?? `${page.section}/${page.slug}`}>
      <Link href={entryPath(page, locale)}>
        <span className="page-link-title">{page.title[locale]}</span>
        <span className="page-link-summary">{page.summary[locale]}</span>
        <Arrow locale={locale} />
      </Link>
      {children.length > 0 && <ul>{children.map(child => <li key={child.key ?? `${child.section}/${child.slug}`}>
        <Link href={entryPath(child, locale)}><span>{child.title[locale]}</span><Arrow locale={locale} /></Link>
      </li>)}</ul>}
    </li>;
  })}</ul>;
}