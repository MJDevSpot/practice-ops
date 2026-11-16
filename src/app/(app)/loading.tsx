import { LoadingSkeleton } from '@/components/ui';

/** Shown while Home loads. */
export default function Loading() {
  return <LoadingSkeleton rows={4} stats={4} />;
}
