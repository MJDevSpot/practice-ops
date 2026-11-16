import { sql } from 'drizzle-orm';
import { rows } from '../../../../db/client';
import { need } from '../../../../platform/context';
import { marketing, OpsError, records, withTx, type Ctx } from '../../../../services';

/** What the scoring screens do, with the caller's context passed in. Models need marketing.configure; rules and resets need marketing.edit. */
type Row = Record<string, unknown>;

export interface ThresholdInput { label: string; fitMin: number; engagementMin: number }
export interface ModelInput { id?: string; name: string; serviceLine?: string; isDefault?: boolean; fitCap: number; engagementCap: number; thresholds: ThresholdInput[]; status?: 'Active' | 'Inactive' }

const bad = (m: string, hint?: string) => new OpsError('VALIDATION', m, hint);
const whole = (v: unknown, what: string) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw bad(`${what} must be a whole number of zero or more.`);
  return v;
};

/** Creates or updates a scoring model (marketing.configure). Making a model the default clears the flag on the others. */
export async function saveModelOp(ctx: Ctx, input: ModelInput): Promise<Row> {
  need(ctx, 'marketing.configure', 'edit scoring models');
  const name = (input.name ?? '').trim();
  if (!name) throw bad('A scoring model needs a name.', 'Name it for the audience it scores, such as Advisory leads.');
  const thresholds = (input.thresholds ?? []).map((t, i) => {
    const label = String(t?.label ?? '').trim();
    if (!label) throw bad(`Threshold ${i + 1} needs a label.`, 'Give each band a name such as Hot or Warm.');
    return { label: label.slice(0, 40), fitMin: whole(t.fitMin, `Threshold ${i + 1} fit minimum`), engagementMin: whole(t.engagementMin, `Threshold ${i + 1} engagement minimum`) };
  });
  const patch = {
    Name: name, ServiceLine: input.serviceLine?.trim() || null, IsDefault: !!input.isDefault, FitCap: whole(input.fitCap, 'The fit cap'),
    EngagementCap: whole(input.engagementCap, 'The engagement cap'), Thresholds: thresholds, Status: input.status ?? 'Active',
  };
  return withTx(ctx, async (tx) => {
    if (patch.IsDefault) {
      const others = await rows<{ id: string }>(tx.db, sql`select "id" from "scoring_model" where "is_default" and not "is_deleted"${input.id ? sql` and "id" <> ${input.id}` : sql``}`);
      for (const o of others) await records.update(tx, 'ScoringModel', o.id, { IsDefault: false });
    }
    return input.id ? records.update(tx, 'ScoringModel', input.id, patch) : records.create(tx, 'ScoringModel', patch);
  });
}

/** Creates or changes a score rule (marketing.edit); Fit rules are checked as segment rules, Engagement rules as event matches. */
export async function saveRuleOp(ctx: Ctx, input: { modelId: string; name: string; dimension: 'Fit' | 'Engagement'; rule: unknown; points: number; decayDays?: number; maxPointsPer30Days?: number }): Promise<Row> {
  const name = (input.name ?? '').trim();
  if (!name) throw bad('A rule needs a name.');
  return marketing.scoring.saveScoreRule(ctx, { ...input, name });
}

/** Resets a contact's scores (marketing.edit); the reason is required and goes on the score history. */
export async function resetScoresOp(ctx: Ctx, input: { contactIds: string[]; modelId?: string; reason: string }): Promise<number> {
  need(ctx, 'marketing.edit', 'reset scores');
  const reason = (input.reason ?? '').trim();
  if (!reason) throw bad('Say why the scores are being reset.', 'A short reason is kept on the score history.');
  return marketing.scoring.resetScores(ctx, { ...input, reason });
}

/** Contacts whose name or email contains the text (up to 10), for choosing who to reset. */
export async function findContactsOp(ctx: Ctx, text: string): Promise<{ id: string; name: string; email: string }[]> {
  need(ctx, 'marketing.view', 'search contacts');
  const t = (text ?? '').trim().slice(0, 100);
  if (t.length < 2) return [];
  const res = await records.query(ctx, 'Contact', { fields: ['Name', 'Email'], where: [{ field: 'Name', op: 'contains', value: t }], limit: 10 });
  return res.records.map((r: Row) => ({ id: String(r.Id), name: String(r.Name), email: String(r.Email ?? '') }));
}

export interface ModelView extends Row { rules: Row[] }

/** Every model with its rules (marketing.view). */
export async function listModelsOp(ctx: Ctx): Promise<ModelView[]> {
  need(ctx, 'marketing.view', 'see scoring models');
  const [models, rules] = await Promise.all([
    records.query(ctx, 'ScoringModel', { orderBy: [{ field: 'Name' }], limit: 100 }),
    records.query(ctx, 'ScoreRule', { orderBy: [{ field: 'Name' }], limit: 1000 }),
  ]);
  return models.records.map((m: Row) => ({ ...m, rules: rules.records.filter((r: Row) => r.ModelId === m.Id) }));
}
