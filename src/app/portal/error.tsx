'use client';

import Link from 'next/link';
import { Button, Card, EmptyState } from '@/components/ui';

/** Portal failure page: plain words for a client, a reference to quote, and a way back to the portal only. */
export default function PortalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <Card role="alert">
      <EmptyState
        title="Something went wrong"
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="primary" onClick={() => reset()}>Try again</Button>
            <Link href="/portal" className="inline-flex h-10 items-center rounded-md border border-rule bg-surface px-4 text-[15px] font-semibold text-ink shadow-card hover:border-ink/40">Back to your projects</Link>
          </div>
        }>
        This page could not be shown. Try again, and if it keeps happening tell your Example Co contact this reference: <span className="num font-semibold text-ink">{error.digest ?? 'not available'}</span>.
      </EmptyState>
    </Card>
  );
}
