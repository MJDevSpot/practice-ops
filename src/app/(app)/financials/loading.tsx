import { LoadingSkeleton } from '@/components/ui';

/** Shown while Financials loads. */
export default function Loading() {
  return <LoadingSkeleton rows={5} stats={4} />;
}
