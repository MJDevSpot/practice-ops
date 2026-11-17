'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';

export type MarketingTab = { href: string; label: string };

/** The screens people use every day. */
export const PRIMARY_TABS: MarketingTab[] = [
  { href: '/marketing/emails', label: 'Emails' },
  { href: '/marketing/templates', label: 'Templates' },
  { href: '/marketing/audiences', label: 'Audiences' },
  { href: '/marketing/broadcasts', label: 'Broadcasts' },
  { href: '/marketing/journeys', label: 'Journeys' },
  { href: '/marketing/campaigns', label: 'Campaigns' },
  { href: '/marketing/reports', label: 'Reports' },
];

/** The less used screens, behind "More". */
export const MORE_TABS: MarketingTab[] = [
  { href: '/marketing/sequences', label: 'Sales sequences' },
  { href: '/marketing/forms', label: 'Forms' },
  { href: '/marketing/texts', label: 'Texts' },
  { href: '/marketing/website', label: 'Website' },
  { href: '/marketing/scoring', label: 'Scoring' },
  { href: '/marketing/ads', label: 'Ads' },
  { href: '/marketing/analytics', label: 'Analytics' },
  { href: '/marketing/attribution', label: 'Attribution' },
  { href: '/marketing/consent', label: 'Consent' },
];

/** The tab a path belongs to, nested pages included; null on the marketing home and outside marketing. */
export function activeMarketingTab(path: string | null | undefined): MarketingTab | null {
  if (!path) return null;
  return [...PRIMARY_TABS, ...MORE_TABS].find((t) => path === t.href || path.startsWith(`${t.href}/`)) ?? null;
}

const FOCUS = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink';

function tabClass(on: boolean): string {
  return `-mb-px block whitespace-nowrap border-b-2 px-3 py-2 text-[15px] font-semibold transition-colors ${FOCUS} ${on ? 'border-ink text-ink' : 'border-transparent text-ink-soft hover:border-rule hover:text-ink'}`;
}

/** The marketing navigation: the everyday screens, then the rest under More. Scrolls sideways on a phone. */
export function MarketingTabs() {
  const path = usePathname();
  const active = activeMarketingTab(path);
  const activeInMore = !!active && MORE_TABS.some((t) => t.href === active.href);
  const [open, setOpen] = useState(false);
  const showMore = open || activeInMore;
  return (
    <nav aria-label="Marketing" className="mb-6 print:hidden">
      <div className="-mx-4 overflow-x-auto overflow-y-hidden border-b border-rule px-4 md:mx-0 md:px-0">
        <ul className="flex gap-1">
          {PRIMARY_TABS.map((t) => (
            <li key={t.href}>
              <Link href={t.href} aria-current={active?.href === t.href ? 'page' : undefined} className={tabClass(active?.href === t.href)}>{t.label}</Link>
            </li>
          ))}
          <li>
            <button type="button" aria-expanded={showMore} aria-controls="marketing-more-tabs"
              onClick={() => setOpen((v) => !v)} disabled={activeInMore}
              className={`${tabClass(activeInMore)} disabled:cursor-default`}>More</button>
          </li>
        </ul>
      </div>
      {showMore && (
        <ul id="marketing-more-tabs" aria-label="More marketing screens" className="-mx-4 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-rule px-4 md:mx-0 md:px-0">
          {MORE_TABS.map((t) => (
            <li key={t.href}>
              <Link href={t.href} aria-current={active?.href === t.href ? 'page' : undefined} className={tabClass(active?.href === t.href)}>{t.label}</Link>
            </li>
          ))}
        </ul>
      )}
    </nav>
  );
}
