import Link from 'next/link';
import { Card, EmptyState } from '@/components/ui';

/** Portal page that does not exist, or a project the client cannot see. */
export default function PortalNotFound() {
  return (
    <Card>
      <EmptyState
        title="We could not find that page"
        action={<Link href="/portal" className="inline-flex h-10 items-center rounded-md bg-navy px-4 text-[15px] font-semibold text-white shadow-card hover:bg-navy-soft">Back to your projects</Link>}>
        The address may be mistyped, or that project is not shared with you. Your Example Co contact can help.
      </EmptyState>
    </Card>
  );
}
