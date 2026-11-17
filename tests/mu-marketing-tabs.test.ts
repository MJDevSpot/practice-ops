/** Package A.1 (#34): marketing navigation. Which tab is active for a path, and every tab points at a real screen. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { activeMarketingTab, MORE_TABS, PRIMARY_TABS } from '../src/components/marketing/tabs';

const ROOT = join(__dirname, '..', 'src', 'app', '(app)');

describe('marketing tabs', () => {
  it('lists the main screens first and the rest under More', () => {
    expect(PRIMARY_TABS.map((t) => t.label)).toEqual(['Emails', 'Templates', 'Audiences', 'Broadcasts', 'Journeys', 'Campaigns', 'Reports']);
    expect(MORE_TABS.map((t) => t.label)).toEqual(['Sales sequences', 'Forms', 'Texts', 'Website', 'Scoring', 'Ads', 'Analytics', 'Attribution', 'Consent']);
  });

  it('every tab href is an existing marketing route with a page', () => {
    for (const t of [...PRIMARY_TABS, ...MORE_TABS]) {
      expect(t.href).toMatch(/^\/marketing\/[a-z]+$/);
      expect(existsSync(join(ROOT, ...t.href.split('/').filter(Boolean), 'page.tsx')), t.href).toBe(true);
    }
  });

  it('marks the tab for the path, including nested pages', () => {
    expect(activeMarketingTab('/marketing/emails')?.label).toBe('Emails');
    expect(activeMarketingTab('/marketing/emails/abc123')?.label).toBe('Emails');
    expect(activeMarketingTab('/marketing/audiences/segments/new')?.label).toBe('Audiences');
    expect(activeMarketingTab('/marketing/texts/consent')?.label).toBe('Texts');
    expect(activeMarketingTab('/marketing/sequences/s1')?.label).toBe('Sales sequences');
    expect(activeMarketingTab('/marketing/consent')?.label).toBe('Consent');
  });

  it('does not match on a shared prefix and has no active tab on the home page', () => {
    expect(activeMarketingTab('/marketing')).toBeNull();
    expect(activeMarketingTab('/marketing/emailsx')).toBeNull();
    expect(activeMarketingTab('/crm/pipeline')).toBeNull();
  });

  it('flags whether the active tab sits under More', () => {
    expect(MORE_TABS.some((t) => t.href === activeMarketingTab('/marketing/ads/choose')?.href)).toBe(true);
    expect(PRIMARY_TABS.some((t) => t.href === activeMarketingTab('/marketing/journeys/j1')?.href)).toBe(true);
  });
});
