import { SignOutButton } from '@clerk/nextjs';
import Link from 'next/link';
import { portalCtx } from '@/auth/portal-session';
import { CLERK_ENABLED } from '@/auth/session';
import { Button, Card, EmptyState } from '@/components/ui';
import { OpsError } from '@/services';
import type { PortalCtx } from '@/portal/service';
import { SITE } from '@/site/config';
import { SiteLogo } from '@/site/logo';

export const dynamic = 'force-dynamic';
export const metadata = { title: { default: 'Client portal', template: `%s · ${SITE.company}` }, robots: { index: false, follow: false } };

/** The portal has its own plain frame: no staff navigation, no search, no timer. */
export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  let p: PortalCtx;
  try {
    p = await portalCtx();
  } catch (e) {
    if (!(e instanceof OpsError) || e.code !== 'UNAUTHENTICATED') throw e;
    return (
      <main className="mx-auto flex min-h-dvh max-w-xl items-center px-4">
        <Card className="w-full">
          <EmptyState title="You do not have portal access yet" action={CLERK_ENABLED ? <SignOutButton><Button>Sign out</Button></SignOutButton> : undefined}>{e.hint}</EmptyState>
        </Card>
      </main>
    );
  }
  return (
    <div className="min-h-dvh">
      <header className="border-b border-rule bg-surface">
        <div className="mx-auto flex h-16 max-w-[980px] items-center justify-between gap-4 px-4 md:px-8">
          <Link href="/portal" className="flex items-center gap-3" aria-label="Portal home">
            <SiteLogo tone="dark" width={96} className="logo-dark h-auto w-[96px]" priority />
            <span className="hidden text-[13px] font-semibold uppercase tracking-[0.18em] text-ink-soft sm:block">Client portal</span>
          </Link>
          <div className="flex items-center gap-4 text-[14px]">
            <span className="hidden text-ink-soft sm:block">{p.contact.name} · {p.contact.accountName}</span>
            {CLERK_ENABLED && <SignOutButton><button className="font-semibold text-ink underline decoration-rule underline-offset-4 hover:decoration-ink">Sign out</button></SignOutButton>}
          </div>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-[980px] px-4 pb-20 pt-8 md:px-8">{children}</main>
    </div>
  );
}
