import { SITE } from './config';

/** The company mark. A text wordmark until a logo is supplied: swap this for an image of the company's logo. */
export function SiteLogo({ tone, width, className }: { tone: 'light' | 'dark'; width: number; priority?: boolean; className?: string }) {
  return (
    <span className={className} style={{ display: 'inline-block', minWidth: width, fontWeight: 700, fontSize: Math.max(16, Math.round(width / 6)), letterSpacing: '0.04em', color: tone === 'light' ? '#fff' : 'inherit' }}>
      {SITE.company}
    </span>
  );
}
