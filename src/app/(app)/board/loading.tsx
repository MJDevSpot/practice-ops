import { LoadingSkeleton } from '@/components/ui';

/** Shown while the Board loads. */
export default function Loading() {
  return <LoadingSkeleton rows={6} />;
}
