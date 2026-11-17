import { automation, marketing, OpsError, records, search, type Ctx } from '../../services';
import type { AutomationGraph, TriggerSpec } from '../../automation/types';
import { simpleCadenceGraph } from './graph';

/** What the journey and CRM-rule screens do, with the caller's context passed in. Each function calls one service; the services re-check every permission. */

type Row = Record<string, unknown>;
export type SettingsPatch = Parameters<typeof automation.versions.updateAutomationSettings>[2];

export const createAutomationFor = (
  ctx: Ctx, input: { name: string; kind: 'Rule' | 'Journey'; subjectType: 'Contact' | 'Deal' | 'Account'; triggers: TriggerSpec[]; graph?: AutomationGraph },
): Promise<Row> => automation.versions.createAutomation(ctx, input);

/** Saves the graph. `newVersion` is true when the automation was Active, so a new version was written and live runs pick it up. */
export async function saveGraphFor(ctx: Ctx, id: string, graph: AutomationGraph, note?: string): Promise<{ automationId: string; version: number; newVersion: boolean }> {
  const before = await records.get(ctx, 'Automation', id);
  const after = await automation.versions.saveGraph(ctx, id, graph, note);
  return { automationId: id, version: Number(after.CurrentVersion), newVersion: Number(after.CurrentVersion) !== Number(before.CurrentVersion) };
}

export const saveSettingsFor = (ctx: Ctx, id: string, patch: SettingsPatch): Promise<Row> => automation.versions.updateAutomationSettings(ctx, id, patch);

/** The deterministic summary the person reads before activating. Changes nothing. */
export const prepareActivationFor = (ctx: Ctx, id: string) => automation.versions.prepareActivation(ctx, id);

/** Activates only after the person has seen the summary and confirmed (`confirmed` true); the service checks automation.activate. */
export async function activateFor(ctx: Ctx, id: string, confirmed: boolean): Promise<Row> {
  if (confirmed !== true) throw new OpsError('VALIDATION', 'Review the summary and confirm before activating.', 'Open the activation summary, read it, then confirm.');
  return automation.versions.activateAutomation(ctx, id);
}
export const pauseFor = (ctx: Ctx, id: string): Promise<Row> => automation.versions.pauseAutomation(ctx, id);
export const resumeFor = (ctx: Ctx, id: string): Promise<Row> => automation.versions.resumeAutomation(ctx, id);
export const archiveFor = (ctx: Ctx, id: string): Promise<Row> => automation.versions.archiveAutomation(ctx, id);

/** The newest 200 runs of one automation (needs automation.view). */
export async function listRunsFor(ctx: Ctx, automationId: string): Promise<Row[]> {
  return (await records.query(ctx, 'AutomationRun', {
    fields: ['SubjectType', 'SubjectId', 'Status', 'CurrentStepId', 'WakeAt', 'EnteredAt', 'ExitedAt', 'ExitReason', 'LastError'],
    where: [{ field: 'AutomationId', value: automationId }], orderBy: [{ field: 'EnteredAt', dir: 'desc' }], limit: 200,
  })).records;
}

export const explainFor = (ctx: Ctx, runId: string) => automation.engine.explainRun(ctx, runId);

/** A new Draft journey made as a simple cadence: `emails` sends (1 to 10) with `gapDays` between them, started by hand (manual trigger). Needs automation.edit. */
export const createCadenceFor = (ctx: Ctx, input: { name: string; emails: number; gapDays: number; triggers?: TriggerSpec[] }): Promise<Row> =>
  automation.versions.createAutomation(ctx, {
    name: input.name, kind: 'Journey', subjectType: 'Contact', triggers: input.triggers ?? [{ id: 't1', kind: 'manual' }],
    graph: simpleCadenceGraph({ emails: input.emails, gapDays: input.gapDays }),
  });

/**
 * Adds people to an Active journey by hand: chosen contacts, or the members of one list or one segment (at most 2,000; the
 * service's message comes back when it is more). Entry policy and suppression still apply; `skipped` says who was left out and why.
 * Needs automation.activate.
 */
export async function enrolPeopleFor(ctx: Ctx, automationId: string, input: { subjectIds?: string[]; listId?: string; segmentId?: string }): Promise<{ entered: number; skipped: { id: string; reason: string }[] }> {
  const ids = (input.subjectIds ?? []).filter((x) => typeof x === 'string' && x);
  const given = [ids.length ? 'people' : '', input.listId ? 'list' : '', input.segmentId ? 'segment' : ''].filter(Boolean);
  if (given.length !== 1) throw new OpsError('VALIDATION', 'Choose people, a list or a segment to add (one of them).', 'Pick who to add, then try again.');
  return automation.engine.enrolManually(ctx, ids.length ? { automationId, subjectIds: ids } : input.listId ? { automationId, listId: input.listId } : { automationId, segmentId: input.segmentId });
}

/** Contacts matching a typed name or address (two letters at least), for the "add a person" picker. */
export async function searchPeopleFor(ctx: Ctx, q: string): Promise<{ id: string; name: string; email: string | null }[]> {
  const term = q.trim();
  if (term.length < 2) return [];
  const out: { id: string; name: string; email: string | null }[] = [];
  for (const h of (await search.search(ctx, term, { objects: ['Contact'], limit: 8 })).results) {
    const c = await records.get(ctx, 'Contact', h.Id);
    out.push({ id: h.Id, name: String(c.Name ?? h.Name), email: (c.Email as string | null) ?? null });
  }
  return out;
}

/** Ties the journey to a campaign, or unties it with null (needs automation.edit). Nothing is sent and nobody becomes a member. */
export const setCampaignFor = (ctx: Ctx, automationId: string, campaignId: string | null): Promise<Row> =>
  marketing.campaigns.attachAsset(ctx, { campaignId, type: 'Automation', id: automationId });
