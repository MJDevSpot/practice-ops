'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/crm/pipeline', label: 'Pipeline', match: ['/crm/pipeline'] },
  { href: '/accounts', label: 'Companies', match: ['/accounts', '/crm/lists/Account'] },
  { href: '/crm/lists/Contact', label: 'Contacts', match: ['/crm/lists/Contact', '/crm/contacts'] },
  { href: '/crm/lists/Deal', label: 'Deals', match: ['/crm/lists/Deal', '/crm/deals', '/crm/quotes'] },
  { href: '/crm/lists/Activity', label: 'Activities', match: ['/crm/lists/Activity'] },
  { href: '/crm/forecast', label: 'Forecast', match: ['/crm/forecast'] },
];

/** The CRM's own navigation: the board, then every company, contact, deal and activity, then the forecast. */
export function CrmTabs() {
  const path = usePathname();
  return (
    <nav aria-label="CRM" className="-mx-4 mb-6 overflow-x-auto overflow-y-hidden print:hidden border-b border-rule px-4 md:mx-0 md:px-0">
      <ul className="flex gap-1">
        {TABS.map((t) => {
          const on = t.match.some((m) => path === m || path.startsWith(`${m}/`));
          return (
            <li key={t.href}>
              <Link href={t.href} aria-current={on ? 'page' : undefined}
                className={`-mb-px block whitespace-nowrap border-b-2 px-3 py-2 text-[15px] font-semibold transition-colors ${on ? 'border-ink text-ink' : 'border-transparent text-ink-soft hover:border-rule hover:text-ink'}`}>{t.label}</Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
