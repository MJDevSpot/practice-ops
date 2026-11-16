import { LoadingSkeleton } from '@/components/ui';

/** Shown while Time loads. */
export default function Loading() {
  return <LoadingSkeleton rows={6} />;
}
