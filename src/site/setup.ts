import type { Ctx } from '../platform/context';

/**
 * One-time, company-specific steps that run after migrations, as the owner (for example, loading an existing
 * engagement). Each `job(source)` call gives a context recorded in the audit trail under that source.
 */
export async function siteSetup(job: (source: string) => Ctx, log: (message: string) => void): Promise<void> {
  void job; void log; // Nothing to load by default.
}
