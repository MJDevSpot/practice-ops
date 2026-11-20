/**
 * The one service layer behind both front doors. Screens and MCP tools import from here and nowhere deeper,
 * so permission checks, validation, period locks and audit apply identically to a person and to an agent.
 */
import './domain/access';
import './domain/contracts';
import './domain/time';
import './domain/close';
import './domain/bank';
import './domain/basecamp';
import './domain/board';
// Phase 0 platform modules that register hooks, write listeners or job handlers at load.
import './platform/custom-fields';
import './platform/collab';
import './integrations/webhooks';
// Phase 1 CRM: hooks, job handlers and the mailbox adapter.
import './crm';
import './integrations/google-ads'; // P5: ad adapters register before ads-import checks configured()
import './integrations/meta';
import './integrations/linkedin';
import './marketing';
import './automation';
import './ops';
import { migrate, openNeon, openPglite, type DbHandle } from './db/client';
import { databasePolicy } from './db/policy';
import { ensureAccessSetup, loadActor } from './domain/access';
import { bootstrap, ensureOwnerGrants, seedDemo } from './domain/seed';
import { ensureCrmSetup } from './crm/grants';
import { ensureMarketingSetup, ensureP3Setup } from './marketing/setup';
import { ensureStarterTemplates } from './marketing/starter-templates';
import { ensureP5Setup } from './marketing/setup';
import { ensureAutomationSetup } from './automation/setup';
import { ensureP4Setup } from './marketing/sms-setup';
import { ensureP6Setup } from './ops/setup';
import { makeCtx, type Channel, type Ctx } from './platform/context';
import { OpsError } from './platform/errors';
import { SITE } from './site/config';

export * as records from './platform/records';
export * as access from './domain/access';
export * as contracts from './domain/contracts';
export * as time from './domain/time';
export * as close from './domain/close';
export * as bank from './domain/bank';
export * as basecamp from './domain/basecamp';
export * as board from './domain/board';
export * as clientView from './domain/client-view';
export * as portalAccess from './domain/portal-access';
export * as core from './domain/core';
export * as jobs from './platform/jobs';
export * as ledger from './platform/ledger';
export * as search from './platform/search';
export * as customFields from './platform/custom-fields';
export * as collab from './platform/collab';
export * as apiKeys from './platform/api-keys';
export * as webhooks from './integrations/webhooks';
export * as crm from './crm';
export * as marketing from './marketing';
export * as automation from './automation';
export * as ads from './marketing/ads-index';
export * as reports from './marketing/reports-index';
export * as ops from './ops';
export * as expenses from './domain/expenses';
export * as exports from './domain/exports';
export * as rateLimit from './public/ratelimit';
export * as invoices from './domain/invoices';
export { unappliedMigrations } from './db/client';
export { OpsError } from './platform/errors';
export { dryRun, has, makeCtx, today, withTx, type Ctx } from './platform/context';

const g = globalThis as unknown as { __practiceOps?: Promise<DbHandle> };

async function open(): Promise<DbHandle> {
  // A preview shares production's DATABASE_URL: refuse before connecting, migrating, bootstrapping or seeding.
  const policy = databasePolicy();
  if (!policy.allowed) throw new OpsError('UNAVAILABLE', `Practice Ops is not available here (${policy.reason}).`, 'Use the production site.');
  const url = process.env.DATABASE_URL;
  const handle = url ? await openNeon(url) : await openPglite(process.env.PGLITE_DIR ?? '.data/pglite');
  if (!url && process.env.NODE_ENV === 'production') throw new Error('DATABASE_URL is required in production.');
  await migrate(handle);
  const email = process.env.OPS_OWNER_EMAIL ?? 'owner@example.test';
  await bootstrap(handle.db, { firstName: process.env.OPS_OWNER_FIRST_NAME ?? SITE.ownerFirstName, lastName: process.env.OPS_OWNER_LAST_NAME, email });
  await ensureOwnerGrants(handle.db);
  await ensureAccessSetup(handle.db);
  await ensureCrmSetup(handle.db);
  await ensureMarketingSetup(handle.db);
  await ensureP3Setup(handle.db);
  await ensureStarterTemplates(handle.db);
  await ensureP5Setup(handle.db);
  await ensureAutomationSetup(handle.db);
  await ensureP4Setup(handle.db);
  await ensureP6Setup(handle.db);
  // Fictional data only, and only where there is no real database. All or nothing, and skipped once clients exist.
  if (!url && process.env.OPS_SEED_DEMO !== 'off') {
    const owner = await loadActor(handle.db, { email });
    if (owner) await seedDemo(makeCtx(handle.db, owner, 'Job', 'demo-seed'));
  }
  return handle;
}

export function database(): Promise<DbHandle> {
  return (g.__practiceOps ??= open().catch((e) => { g.__practiceOps = undefined; throw e; }));
}

/** Builds the request context for a signed-in user. Throws UNAUTHENTICATED when the identity maps to no active user. */
export async function ctxFor(identity: { userId?: string; clerkUserId?: string; email?: string }, channel: Channel, clientName?: string): Promise<Ctx> {
  const { db } = await database();
  const actor = await loadActor(db, identity);
  if (!actor) throw new OpsError('UNAUTHENTICATED', 'No active Practice Ops user matches this sign-in.', 'Ask a user who manages users to invite you.');
  return makeCtx(db, actor, channel, clientName);
}
