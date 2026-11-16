import Link from 'next/link';
import { Card, EmptyState } from '@/components/ui';

/** Shown for an address that does not exist. */
export default function NotFound() {
  return (
    <main id="main" className="mx-auto flex min-h-[60dvh] max-w-xl items-center px-4 py-10">
      <Card className="w-full">
        <EmptyState
          title="We could not find that page"
          action={<Link href="/" className="inline-flex h-10 items-center rounded-md bg-navy px-4 text-[15px] font-semibold text-white shadow-card hover:bg-navy-soft">Go to Home</Link>}>
          The address may be mistyped, or the record may have been removed or may not be shared with you.
        </EmptyState>
      </Card>
    </main>
  );
}
