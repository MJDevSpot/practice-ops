import { LoadingSkeleton } from '@/components/ui';

/** Shown while Projects loads. */
export default function Loading() {
  return <LoadingSkeleton rows={6} />;
}
