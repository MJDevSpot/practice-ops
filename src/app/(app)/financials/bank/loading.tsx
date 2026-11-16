import { LoadingSkeleton } from '@/components/ui';

/** Shown while the bank match screen loads. */
export default function Loading() {
  return <LoadingSkeleton rows={6} />;
}
