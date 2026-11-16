import { automation, OpsError, records, type Ctx } from '../../services';
import type { AutomationGraph, TriggerSpec } from '../../automation/types';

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
