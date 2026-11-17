import '../src/services';
import { migrate, openPglite, type DbHandle } from '../src/db/client';
import { applyPreset, loadActor } from '../src/domain/access';
import { bootstrap } from '../src/domain/seed';
import { ensureCrmSetup } from '../src/crm/grants';
import { ensureMarketingSetup, ensureP3Setup } from '../src/marketing/setup';
import { ensureP5Setup } from '../src/marketing/setup';
import { ensureAutomationSetup } from '../src/automation/setup';
import { ensureP4Setup } from '../src/marketing/sms-setup';
import { ensureP6Setup } from '../src/ops/setup';
import { makeCtx, type Ctx } from '../src/platform/context';
import { assignVariant } from '../src/marketing/sequences';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';

export interface World { handle: DbHandle; owner: Ctx; as(email: string, channel?: 'Screen' | 'MCP'): Promise<Ctx> }

/** A fresh in-memory Postgres with migrations and first-run setup, fixed at a known date. */
export async function world(now = '2026-11-12T15:00:00Z'): Promise<World> {
  const handle = await openPglite();
  await migrate(handle);
  const boot = await bootstrap(handle.db, { firstName: 'Morgan', email: 'owner@example.test' });
  await ensureCrmSetup(handle.db);
  await ensureMarketingSetup(handle.db);
  await ensureP3Setup(handle.db);
  await ensureP5Setup(handle.db);
  await ensureAutomationSetup(handle.db);
  await ensureP4Setup(handle.db);
  await ensureP6Setup(handle.db);
  const at = (c: Ctx): Ctx => ({ ...c, now: new Date(now) });
  const owner = at(makeCtx(handle.db, boot!.actor, 'Screen'));
  return {
    handle, owner,
    async as(email, channel = 'Screen') {
      const actor = await loadActor(handle.db, { email });
      if (!actor) throw new Error(`no user ${email}`);
      return at(makeCtx(handle.db, actor, channel, channel === 'MCP' ? 'vitest-client' : undefined));
    },
  };
}

export async function addUser(w: World, firstName: string, preset: string) {
  const email = `${firstName.toLowerCase()}@example.test`;
  const user = await create(w.owner, 'User', { FirstName: firstName, Email: email, UserType: 'Contractor' });
  await applyPreset(w.owner, user.Id, preset);
  return { user, ctx: await w.as(email) };
}

/** One step of a legacy marketing sequence (registry-shaped, as saveStep would have stored it). */
export interface LegacyStep {
  stepNumber: number; type?: 'AutoEmail' | 'ManualEmail' | 'Task' | 'LinkedInTask' | 'AutoText'; delayMinutes?: number; emailId?: string;
  subject?: string; body?: string; taskTitle?: string; variants?: unknown[]; textTemplateId?: string; isActive?: boolean;
}

/**
 * #42 (ruling Q1): a Marketing sequence and its enrolments as a database from before Phase 7 holds them, since createSequence
 * and enroll refuse Marketing. P8.6 removed the marketing branch of the engine, so this now seeds history for tests that
 * prove a refusal, the read-only "Retired" display, or that the tick sends nothing for a Marketing enrolment. The sequence and steps are written through records
 * (system), enrolments through ledger.append, with the first send due after the first active step's delay (as enroll did)
 * and A/B variants assigned per step as enroll assigned them. `extra` sets other Sequence fields (Goal, SendWindow, ...).
 */
export async function seedLegacyMarketingSequence(ctx: Ctx, input: {
  name: string; steps: LegacyStep[]; subscriptionTypeId?: string; status?: 'Draft' | 'Active' | 'Paused'; extra?: Record<string, unknown>;
  enrolments?: { contactId: string; stepNumber?: number; nextStepAt?: Date; status?: 'Active' | 'Paused'; enrolledAt?: Date }[];
}): Promise<{ sequenceId: string; enrollmentIds: string[] }> {
  const SYS = { system: true } as const;
  const seq = await create(ctx, 'Sequence', {
    Name: input.name, Kind: 'Marketing', Status: 'Draft', OwnerId: ctx.actor.userId,
    ...(input.subscriptionTypeId ? { SubscriptionTypeId: input.subscriptionTypeId } : {}), ...(input.extra ?? {}),
  }, SYS);
  const sequenceId = seq.Id as string;
  for (const s of input.steps) {
    await create(ctx, 'SequenceStep', {
      Name: `${input.name} step ${s.stepNumber}`, SequenceId: sequenceId, StepNumber: s.stepNumber, Type: s.type ?? 'AutoEmail', DelayMinutes: s.delayMinutes ?? 0,
      EmailId: s.emailId ?? null, Subject: s.subject ?? null, Body: s.body ?? null, TaskTitle: s.taskTitle ?? null, Variants: s.variants ?? null,
      TextTemplateId: s.textTemplateId ?? null, IsActive: s.isActive ?? true,
    }, SYS);
  }
  if ((input.status ?? 'Active') !== 'Draft') await update(ctx, 'Sequence', sequenceId, { Status: input.status ?? 'Active' }, SYS);
  const active = input.steps.filter((s) => s.isActive !== false).sort((a, b) => a.stepNumber - b.stepNumber);
  const enrollmentIds: string[] = [];
  for (const e of input.enrolments ?? []) {
    const stepNumber = e.stepNumber ?? active[0]!.stepNumber;
    const at = e.enrolledAt ?? ctx.now;
    const delay = Number(active.find((s) => s.stepNumber === stepNumber)?.delayMinutes ?? 0);
    const [id] = await ledger.append(ctx, 'Enrollment', [{
      SequenceId: sequenceId, ContactId: e.contactId, Kind: 'Marketing', Status: e.status ?? 'Active', StepNumber: stepNumber,
      NextStepAt: (e.nextStepAt ?? new Date(at.getTime() + delay * 60_000)).toISOString(), EnrolledById: ctx.actor.userId, EnrolledAt: at.toISOString(),
    }]);
    const withVariants = active.filter((s) => Array.isArray(s.variants) && s.variants.length);
    if (withVariants.length) {
      const v: Record<string, unknown> = {};
      for (const s of withVariants) v[String(s.stepNumber)] = assignVariant(id as string, s.stepNumber, s.variants as never);
      await ledger.update(ctx, 'Enrollment', [id as string], { Variants: v });
    }
    enrollmentIds.push(id as string);
  }
  return { sequenceId, enrollmentIds };
}

/**
 * A Connected Google mailbox with send access for `ctx`'s user (no tokens: nothing here reaches Gmail), so a test can run a
 * sales sequence where the sequence's kind is incidental (#42 moved such tests off Marketing). Returns its Id.
 */
export async function seedSendingMailbox(ctx: Ctx, emailAddress: string): Promise<string> {
  const m = await create(ctx, 'MailboxConnection', {
    Name: emailAddress, UserId: ctx.actor.userId, Provider: 'Google', EmailAddress: emailAddress, Status: 'Connected',
    GrantedScopes: 'openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
  }, { system: true });
  return m.Id as string;
}
