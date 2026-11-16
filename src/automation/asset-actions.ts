/** Per-asset actions: one trigger, one step (package 3.11). */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, need, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { get } from '../platform/records';
import type { Step, StepType, TriggerSpec } from './types';
import { activateAutomation, archiveAutomation, createAutomation, updateAutomationSettings } from './versions';

/** Steps that send or call out: activation is always a separate human step. */
const HUMAN_ONLY: ReadonlySet<StepType> = new Set(['send_email', 'sequence_enroll', 'webhook']);
const STEP_ID = 'action';

type Asset = { formId?: string; linkId?: string; pathPrefix?: string };

/** Stable identity of an asset trigger: which asset it watches. */
function assetKey(t: TriggerSpec | undefined): string | null {
  if (!t) return null;
  if (t.kind === 'form.submitted' && t.formId) return `form:${t.formId}`;
  if (t.kind === 'event.received' && t.match?.linkId) return `link:${t.match.linkId}`;
  if (t.kind === 'event.received' && t.match?.type === 'PageView' && t.match.pathPrefix) return `path:${t.match.pathPrefix}`;
  return null;
}

async function triggerFor(ctx: Ctx, asset: Asset): Promise<{ trigger: TriggerSpec; label: string }> {
  const named = [asset.formId, asset.linkId, asset.pathPrefix].filter((x) => typeof x === 'string' && x !== '');
  if (named.length !== 1) throw invalid('Name exactly one asset: a form, a tracked link or a page path.', 'Pass formId, linkId or pathPrefix.');
  if (asset.formId) {
    const f = await get(ctx, 'Form', asset.formId);
    return { trigger: { id: 'asset', kind: 'form.submitted', formId: f.Id as string }, label: `form ${String(f.Name)}` };
  }
  if (asset.linkId) {
    const l = await get(ctx, 'TrackedLink', asset.linkId);
    const type = l.Kind === 'File' ? 'Download' : 'LinkClick';
    return { trigger: { id: 'asset', kind: 'event.received', match: { type, linkId: l.Id as string } }, label: `link ${String(l.Name)}` };
  }
  const prefix = String(asset.pathPrefix).slice(0, 200);
  if (!prefix.startsWith('/')) throw invalid('A page path starts with "/".', 'Use a path such as /pricing.');
  return { trigger: { id: 'asset', kind: 'event.received', match: { type: 'PageView', pathPrefix: prefix } }, label: `pages ${prefix}` };
}

async function assetAutomations(ctx: Ctx): Promise<Row[]> {
  const ids = await rows<{ id: string }>(ctx.db, sql`select "id" from "automation" where "kind" = 'AssetAction' and "status" <> 'Archived' and not "is_deleted" order by "created_date", "id"`);
  const out: Row[] = [];
  for (const r of ids) out.push(await get(ctx, 'Automation', r.id));
  return out;
}

const stepTypeOf = async (ctx: Ctx, a: Row): Promise<string | undefined> => {
  const [v] = await rows<{ graph: { steps?: Record<string, Step> } }>(ctx.db, sql`select "graph" from "automation_version"
    where "automation_id" = ${a.Id} and "version_number" = ${a.CurrentVersion} and not "is_deleted"`);
  return Object.values(v?.graph?.steps ?? {})[0]?.type;
};

/** One trigger, one step: form submit, tracked link click, file download or page-view path. Activation is human only
 *  when the action sends (send_email, sequence_enroll) or calls a webhook. */
export async function setAssetAction(ctx: Ctx, input: { asset: { formId?: string; linkId?: string; pathPrefix?: string }; step: Omit<Step, 'id'> }): Promise<Row> {
  need(ctx, 'automation.edit', 'set asset actions');
  const { trigger, label } = await triggerFor(ctx, input.asset ?? {});
  const step: Step = { id: STEP_ID, type: input.step.type, config: { ...(input.step.config ?? {}) } };
  const key = assetKey(trigger);
  // Replace: the same asset and step type archives the earlier action.
  for (const old of await assetAutomations(ctx)) {
    if (assetKey((old.Triggers as TriggerSpec[])?.[0]) === key && (await stepTypeOf(ctx, old)) === step.type) await archiveAutomation(ctx, old.Id as string);
  }
  const created = await createAutomation(ctx, {
    name: `Asset action: ${step.type} on ${label}`.slice(0, 200), kind: 'AssetAction', subjectType: 'Contact', triggers: [trigger],
    graph: { start: STEP_ID, steps: { [STEP_ID]: step } },
  });
  // ReEnter on its one trigger: it fires once per trigger event (each submission, each click); signals dedupe replays.
  await updateAutomationSettings(ctx, created.Id as string, { entryPolicy: 'ReEnter', reEntryTriggerIds: [trigger.id] });
  if (HUMAN_ONLY.has(step.type)) {
    return { ...(await get(ctx, 'Automation', created.Id as string)), Notice: 'Left as a draft: an action that sends or calls out is activated by a person with permission to activate automations.' };
  }
  if (!has(ctx, 'automation.activate')) {
    return { ...(await get(ctx, 'Automation', created.Id as string)), Notice: 'Left as a draft: you do not have permission to activate automations, so ask someone who does.' };
  }
  try {
    return await activateAutomation(ctx, created.Id as string);
  } catch (e) {
    if (e instanceof OpsError && (e.code === 'PERMISSION_DENIED' || e.code === 'NOT_FOUND')) {
      return { ...(await get(ctx, 'Automation', created.Id as string)), Notice: `Left as a draft: ${e.message}` };
    }
    throw e;
  }
}

/** The AssetAction automations attached to a form or link. */
export async function assetActions(ctx: Ctx, asset: { formId?: string; linkId?: string }): Promise<Row[]> {
  need(ctx, 'automation.view', 'view automations');
  const key = asset.formId ? `form:${asset.formId}` : asset.linkId ? `link:${asset.linkId}` : null;
  if (!key) return [];
  return (await assetAutomations(ctx)).filter((a) => assetKey((a.Triggers as TriggerSpec[])?.[0]) === key);
}
