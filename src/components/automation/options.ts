import { OBJECTS } from '../../platform/objects';
import { canSee } from '../../platform/records';
import { records, type Ctx } from '../../services';

/** The choices the inspectors offer, loaded as the signed-in user so they only see what they may use. */
export interface Opt { id: string; name: string }
export interface FieldOpt { name: string; label: string; kind: string; values?: string[]; settable: boolean }
export interface BuilderOptions {
  emails: Opt[]; /** Ready text templates, with the frozen body for the inspector. */ textTemplates: (Opt & { body: string })[]; lists: Opt[]; sequences: Opt[]; segments: Opt[]; forms: Opt[]; campaigns: Opt[]; users: Opt[]; pipelines: Opt[];
  stages: (Opt & { pipelineId: string })[];
  fields: Record<'Contact' | 'Deal' | 'Account' | 'Activity', FieldOpt[]>;
}

const q = async (ctx: Ctx, object: string, where: { field: string; value: unknown }[] = []): Promise<Record<string, unknown>[]> => {
  try { return (await records.query(ctx, object, { fields: ['Name'], where, orderBy: [{ field: 'Name' }], limit: 200 })).records; } catch { return []; }
};
const opt = (r: Record<string, unknown>): Opt => ({ id: String(r.Id), name: String(r.Name ?? r.Id) });

function fieldsOf(ctx: Ctx, object: keyof BuilderOptions['fields']): FieldOpt[] {
  const o = OBJECTS[object];
  if (!o) return [];
  return Object.entries(o.fields)
    .filter(([, d]) => !d.secret && canSee(ctx, d))
    .map(([name, d]) => ({
      name, label: d.label ?? name, kind: d.kind, values: d.values ? [...d.values] : undefined,
      settable: !d.computed && !d.system && !d.immutable,
    }));
}

/** Everything the builder's pickers need, in one pass. Pickers the user may not read come back empty. */
export async function loadOptions(ctx: Ctx): Promise<BuilderOptions> {
  const [emails, lists, sequences, segments, forms, campaigns, users, pipelines, stages, texts] = await Promise.all([
    q(ctx, 'Email', [{ field: 'Status', value: 'Ready' }]), q(ctx, 'List'), q(ctx, 'Sequence'), q(ctx, 'Segment'), q(ctx, 'Form'), q(ctx, 'Campaign'), q(ctx, 'User'),
    q(ctx, 'Pipeline'), q(ctx, 'PipelineStage'),
    records.query(ctx, 'TextTemplate', { fields: ['Name', 'Body'], where: [{ field: 'Status', value: 'Ready' }], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => r.records, () => [] as Record<string, unknown>[]),
  ]);
  let stageRows = stages;
  try { stageRows = (await records.query(ctx, 'PipelineStage', { fields: ['Name', 'PipelineId', 'SortOrder'], orderBy: [{ field: 'SortOrder' }], limit: 200 })).records; } catch { /* keep names only */ }
  return {
    emails: emails.map(opt), textTemplates: texts.map((t) => ({ ...opt(t), body: String(t.Body ?? '') })), lists: lists.map(opt), sequences: sequences.map(opt), segments: segments.map(opt), forms: forms.map(opt), campaigns: campaigns.map(opt), users: users.map(opt),
    pipelines: pipelines.map(opt), stages: stageRows.map((s) => ({ ...opt(s), pipelineId: String(s.PipelineId ?? '') })),
    fields: { Contact: fieldsOf(ctx, 'Contact'), Deal: fieldsOf(ctx, 'Deal'), Account: fieldsOf(ctx, 'Account'), Activity: fieldsOf(ctx, 'Activity') },
  };
}
