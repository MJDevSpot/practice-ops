'use client';

import Link from 'next/link';
import { Button, Card, EmptyState } from '@/components/ui';

/** Shown when a screen fails to render. Never shows the error text: only a reference support can look up. */
export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main id="main" className="mx-auto flex min-h-[60dvh] max-w-xl items-center px-4 py-10">
      <Card className="w-full" role="alert">
        <EmptyState
          title="Something went wrong on our side"
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button variant="primary" onClick={() => reset()}>Try again</Button>
              <Link href="/" className="inline-flex h-10 items-center rounded-md border border-rule bg-surface px-4 text-[15px] font-semibold text-ink shadow-card hover:border-ink/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink focus-visible:ring-offset-2">Go to Home</Link>
            </div>
          }>
          This page could not be shown. Try again, and if it keeps happening send us this reference: <span className="num font-semibold text-ink">{error.digest ?? 'not available'}</span>.
        </EmptyState>
      </Card>
    </main>
  );
}
