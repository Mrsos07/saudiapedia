'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Fragment, useEffect, useRef, useState } from 'react';
import type { Locale } from '@/lib/encyclopedia';
import { brand, navigationLabel, type NavigationItem } from '@/lib/site';

const subsectionHref = (locale: Locale, path: string, label: string) => `/${locale}/${path}?category=${encodeURIComponent(label)}`;

export function SiteHeader({ locale, navigation }: { locale: Locale; navigation: readonly NavigationItem[] }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  // The open dropdown remembers the page it was opened on, so any navigation closes it.
  const [opened, setOpened] = useState<{ path: string; page: string } | null>(null);
  const menu = opened?.page === pathname ? opened.path : null;
  const navRef = useRef<HTMLElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const openMenu = (path: string) => { clearTimeout(closeTimer.current); setOpened({ path, page: pathname }); };
  const closeMenu = () => { clearTimeout(closeTimer.current); setOpened(null); };
  const scheduleClose = () => { clearTimeout(closeTimer.current); closeTimer.current = setTimeout(() => setOpened(null), 180); };
  // Close on any press outside the header navigation.
  useEffect(() => {
    if (!menu) return;
    const outside = (event: PointerEvent) => { if (!navRef.current?.contains(event.target as Node)) closeMenu(); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [menu]);
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  const other = locale === 'ar' ? 'en' : 'ar';
  const otherPath = pathname.replace(/^\/(ar|en)(?=\/|$)/, `/${other}`);
  return <>
    <header className="site-header">
      <div className="container header-inner">
        <Link href={`/${locale}`} className="brand" aria-label={brand[locale]} onClick={() => setOpen(false)}>
          <Image src="/brand/saudi-map-logo.svg" alt="" width={61} height={52} priority />
          <span><strong>{locale === 'ar' ? 'موسوعة السعودية' : 'Saudi Encyclopedia'}</strong><small>saudiknowledge.com</small></span>
        </Link>
        <nav ref={navRef} className="desktop-nav" aria-label={locale === 'ar' ? 'الأقسام الرئيسية' : 'Main navigation'}>
          {navigation.map(item => {
            const link = <Link href={`/${locale}/${item.path}`} title={item[locale]} onClick={closeMenu} aria-current={(pathname.split('/')[2] === item.path || (item.path === 'notable-figures' && ['people', 'rulers'].includes(pathname.split('/')[2]))) ? 'page' : undefined}>{navigationLabel(item, locale)}</Link>;
            if (!item.subsections?.length) return <Fragment key={item.path}>{link}</Fragment>;
            const expanded = menu === item.path;
            const id = `submenu-${item.path}`;
            // One dropdown at a time: hover opens it (with a short close delay), the chevron toggles it for touch/keyboard.
            return <div key={item.path} className={`nav-item${expanded ? ' open' : ''}`}
              onMouseEnter={() => openMenu(item.path)} onMouseLeave={scheduleClose}
              onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) closeMenu(); }}
              onKeyDown={event => { if (event.key === 'Escape' && expanded) { closeMenu(); (event.currentTarget.querySelector('.nav-toggle') as HTMLElement | null)?.focus(); } }}>
              {link}
              <button type="button" className="nav-toggle" aria-expanded={expanded} aria-controls={id} aria-label={`${locale === 'ar' ? 'الأقسام الفرعية:' : 'Subsections:'} ${item[locale]}`} onClick={() => (expanded ? closeMenu() : openMenu(item.path))}><span aria-hidden="true" /></button>
              <ul id={id} className="nav-submenu" hidden={!expanded}>{item.subsections.map(label => <li key={label}><Link href={subsectionHref(locale, item.path, label)} onClick={closeMenu}>{label}</Link></li>)}</ul>
            </div>;
          })}
        </nav>
        <div className="header-actions">
          <Link href={otherPath} className="language-link" lang={other} onClick={() => setOpen(false)}>{locale === 'ar' ? 'English' : 'العربية'}</Link>
          <Link href={`/${locale}/search`} className="header-search">{locale === 'ar' ? 'ابحث' : 'Search'}</Link>
          <button className="menu-toggle" type="button" aria-expanded={open} aria-controls="mobile-navigation" onClick={() => setOpen(!open)}>{locale === 'ar' ? (open ? 'إغلاق' : 'القائمة') : (open ? 'Close' : 'Menu')}</button>
        </div>
      </div>
      {open && <nav id="mobile-navigation" className="mobile-nav container" aria-label={locale === 'ar' ? 'قائمة الجوال' : 'Mobile navigation'}>{navigation.map(item => <Fragment key={item.path}><Link className={item.subsections?.length ? 'mobile-parent' : undefined} href={`/${locale}/${item.path}`} title={item[locale]} onClick={() => setOpen(false)}>{navigationLabel(item, locale)}</Link>{item.subsections?.map(label => <Link key={label} className="mobile-subsection" href={subsectionHref(locale, item.path, label)} onClick={() => setOpen(false)}>{label}</Link>)}</Fragment>)}</nav>}
    </header>
  </>;
}