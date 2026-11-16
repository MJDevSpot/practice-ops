/** Segment rule tree and SQL compiler (package 2.4). */
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { customFieldsFor, type CustomFieldDef } from '../platform/custom-fields';
import { invalid, OpsError } from '../platform/errors';
import { col, type FieldDef, type ObjectDef } from '../platform/fields';
import { register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { assertReadable, canRead, canSee, coerceAs, get, param, query, registerHooks, rowScope, update } from '../platform/records';
import { emitSignal } from '../automation/signals';
import { WEB_EVENT_TYPES } from './p3-objects';
import type { EventMatch } from './p3-types';
import type { SegmentRule } from './types';

/** Deepest allowed nesting (the root is depth 1) and the most nodes in one tree. */
export const MAX_RULE_DEPTH = 6;
export const MAX_RULE_NODES = 50;
export const RULE_OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'isNull', 'notNull'] as const;
const ENGAGEMENT_KINDS = ['opened', 'clicked', 'sent', 'none'] as const;
const NODE_KINDS = ['all', 'any', 'not', 'field', 'inList', 'engagement', 'web', 'score'] as const;
/** EventMatch keys a web rule may name besides `type`; all are text of at most MATCH_TEXT_MAX characters. */
const MATCH_KEYS = ['name', 'pathPrefix', 'formId', 'linkId', 'emailId'] as const;
const MATCH_TEXT_MAX = 512;
const LABEL_MAX = 64;
const SCORE_DIMENSIONS = ['fit', 'engagement'] as const;
const SCORE_OPS = ['gte', 'lt'] as const;
const FIELD_NAME = /^(Account\.)?(Custom\.)?[A-Z][A-Za-z0-9]{0,63}$/;
const ID = /^[a-z]{2,5}_[A-Za-z0-9_-]{1,64}$/;

// ── Validation ─────────────────────────────────────────────────────────────────────────────────────

const bad = (path: string, message: string) =>
  invalid(`Segment rules are not valid at ${path || 'the top level'}: ${message}`, 'Each node is one of all, any, not, field/op/value, inList, engagement, web or score.', { path });
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

/** Throws OpsError VALIDATION naming the path of the bad node (e.g. `all[1].any[0].op`). Returns a clean copy. */
export function validateRules(rules: unknown): SegmentRule {
  let count = 0;
  const walk = (node: unknown, path: string, depth: number): SegmentRule => {
    if (depth > MAX_RULE_DEPTH) throw bad(path, `rules may nest at most ${MAX_RULE_DEPTH} levels deep.`);
    if (++count > MAX_RULE_NODES) throw bad(path, `a rule tree may have at most ${MAX_RULE_NODES} nodes.`);
    if (!isPlain(node)) throw bad(path, 'expected an object.');
    const kinds = NODE_KINDS.filter((k) => node[k] !== undefined);
    if (kinds.length !== 1) throw bad(path, kinds.length ? `use only one of ${kinds.join(', ')} in one node.` : 'the node is empty.');
    const kind = kinds[0]!;
    const allowed = kind === 'field' ? ['field', 'op', 'value'] : [kind];
    const extra = Object.keys(node).filter((k) => !allowed.includes(k) && node[k] !== undefined);
    if (extra.length) throw bad(join(path, extra[0]!), `"${extra[0]}" does not belong in a ${kind} node.`);
    switch (kind) {
      case 'all': case 'any': {
        const list = node[kind];
        if (!Array.isArray(list) || list.length === 0) throw bad(join(path, kind), 'expected a non-empty list of rules.');
        return { [kind]: list.map((c, i) => walk(c, `${join(path, kind)}[${i}]`, depth + 1)) };
      }
      case 'not': return { not: walk(node.not, join(path, 'not'), depth + 1) };
      case 'inList': {
        if (typeof node.inList !== 'string' || !ID.test(node.inList)) throw bad(join(path, 'inList'), 'expected a list Id.');
        return { inList: node.inList };
      }
      case 'engagement': {
        const e = node.engagement;
        const p = join(path, 'engagement');
        if (!isPlain(e)) throw bad(p, 'expected { kind, days, emailId? }.');
        const unknown = Object.keys(e).find((k) => !['kind', 'days', 'emailId'].includes(k));
        if (unknown) throw bad(`${p}.${unknown}`, `"${unknown}" is not an engagement setting.`);
        if (!ENGAGEMENT_KINDS.includes(e.kind as never)) throw bad(`${p}.kind`, `use one of ${ENGAGEMENT_KINDS.join(', ')}.`);
        if (typeof e.days !== 'number' || !Number.isInteger(e.days) || e.days < 1 || e.days > 3650) throw bad(`${p}.days`, 'expected whole days from 1 to 3650.');
        if (e.emailId !== undefined && (typeof e.emailId !== 'string' || !ID.test(e.emailId))) throw bad(`${p}.emailId`, 'expected an email Id.');
        return { engagement: { kind: e.kind as 'opened', days: e.days, ...(e.emailId !== undefined ? { emailId: e.emailId as string } : {}) } };
      }
      case 'web': return { web: validateWeb(node.web, join(path, 'web')) };
      case 'score': return { score: validateScore(node.score, join(path, 'score')) };
      default: {
        if (typeof node.field !== 'string' || !FIELD_NAME.test(node.field)) {
          throw bad(join(path, 'field'), 'expected a field name such as Email, Account.Industry or Custom.Tier.');
        }
        if (!RULE_OPS.includes(node.op as never)) throw bad(join(path, 'op'), `use one of ${RULE_OPS.join(', ')}.`);
        const op = node.op as (typeof RULE_OPS)[number];
        const vp = join(path, 'value');
        if (op === 'isNull' || op === 'notNull') {
          if (node.value !== undefined) throw bad(vp, `${op} takes no value.`);
          return { field: node.field, op };
        }
        if (op === 'in') {
          if (!Array.isArray(node.value) || node.value.length === 0 || node.value.length > 500) throw bad(vp, '"in" needs a list of 1 to 500 values.');
          node.value.forEach((v, i) => { if (!isScalar(v)) throw bad(`${vp}[${i}]`, 'expected text, a number or true/false.'); });
          return { field: node.field, op, value: [...node.value] };
        }
        if (node.value === undefined || (node.value !== null && !isScalar(node.value))) throw bad(vp, 'expected text, a number, true/false or null.');
        if (node.value === null && op !== 'eq' && op !== 'ne') throw bad(vp, `${op} needs a value.`);
        return { field: node.field, op, value: node.value };
      }
    }
  };
  return walk(rules, '', 1);
}

const wholeIn = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

function validateWeb(e: unknown, p: string): NonNullable<SegmentRule['web']> {
  if (!isPlain(e)) throw bad(p, 'expected { match, minCount, days }.');
  const unknown = Object.keys(e).find((k) => !['match', 'minCount', 'days'].includes(k));
  if (unknown) throw bad(`${p}.${unknown}`, `"${unknown}" is not a web rule setting.`);
  const m = e.match;
  const mp = `${p}.match`;
  if (!isPlain(m)) throw bad(mp, 'expected { type, name?, pathPrefix?, formId?, linkId?, emailId? }.');
  const extra = Object.keys(m).find((k) => k !== 'type' && !(MATCH_KEYS as readonly string[]).includes(k));
  if (extra) throw bad(`${mp}.${extra}`, `"${extra}" is not a matching field.`);
  // Web rules count web events only; email opens and replies are engagement rules.
  if (!(WEB_EVENT_TYPES as readonly unknown[]).includes(m.type)) throw bad(`${mp}.type`, `use one of ${WEB_EVENT_TYPES.join(', ')}.`);
  const match: Record<string, string> = { type: m.type as string };
  for (const k of MATCH_KEYS) {
    if (m[k] === undefined || m[k] === null || m[k] === '') continue;
    if (typeof m[k] !== 'string' || (m[k] as string).length > MATCH_TEXT_MAX) throw bad(`${mp}.${k}`, `expected text of at most ${MATCH_TEXT_MAX} characters.`);
    match[k] = m[k] as string;
  }
  if (!wholeIn(e.minCount, 1, 10_000)) throw bad(`${p}.minCount`, 'expected a whole number of events from 1 to 10000.');
  if (!wholeIn(e.days, 1, 3650)) throw bad(`${p}.days`, 'expected whole days from 1 to 3650.');
  return { match: match as unknown as EventMatch, minCount: e.minCount, days: e.days };
}

function validateScore(e: unknown, p: string): NonNullable<SegmentRule['score']> {
  if (!isPlain(e)) throw bad(p, 'expected { modelId?, dimension, op, value } or { modelId?, label }.');
  const byLabel = e.label !== undefined;
  const allowed = byLabel ? ['modelId', 'label'] : ['modelId', 'dimension', 'op', 'value'];
  if (byLabel && ['dimension', 'op', 'value'].some((k) => e[k] !== undefined)) throw bad(p, 'compare either a label or a dimension, not both.');
  const unknown = Object.keys(e).find((k) => !allowed.includes(k) && e[k] !== undefined);
  if (unknown) throw bad(`${p}.${unknown}`, `"${unknown}" is not a score rule setting.`);
  if (e.modelId !== undefined && (typeof e.modelId !== 'string' || !ID.test(e.modelId))) throw bad(`${p}.modelId`, 'expected a scoring model Id.');
  const model = e.modelId !== undefined ? { modelId: e.modelId as string } : {};
  if (byLabel) {
    if (typeof e.label !== 'string' || !e.label.trim() || e.label.length > LABEL_MAX) throw bad(`${p}.label`, `expected a label of 1 to ${LABEL_MAX} characters.`);
    return { ...model, label: e.label };
  }
  if (!(SCORE_DIMENSIONS as readonly unknown[]).includes(e.dimension)) throw bad(`${p}.dimension`, `use one of ${SCORE_DIMENSIONS.join(', ')}.`);
  if (!(SCORE_OPS as readonly unknown[]).includes(e.op)) throw bad(`${p}.op`, `use one of ${SCORE_OPS.join(', ')}.`);
  if (!wholeIn(e.value, -1_000_000, 1_000_000)) throw bad(`${p}.value`, 'expected a whole number of points.');
  return { ...model, dimension: e.dimension as 'fit', op: e.op as 'gte', value: e.value };
}

const isScalar = (v: unknown) => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

// ── Compiler ───────────────────────────────────────────────────────────────────────────────────────

const ident = (name: string) => sql.raw(`"${name}"`);
const tbl = (name: string) => ident(OBJECTS[name]!.table);
const noField = (path: string, name: string) =>
  invalid(`There is no contact field "${name}" you can filter on${path ? ` (at ${path})` : ''}.`, 'Call describe_object for Contact or Account.', { path: path ? `${path}.field` : 'field' });

/** Custom definitions by object, when the caller loaded them; null means infer each value's type from the value. */
type Defs = { Contact: CustomFieldDef[]; Account: CustomFieldDef[] } | null;

/** `Custom.<ApiName>` as a typed expression; the ApiName is bound, never part of the SQL text. */
function customExpr(kind: string, apiName: string): SQL {
  const json = sql`("custom" -> ${apiName}::text)`;
  const text = sql`("custom" ->> ${apiName}::text)`;
  switch (kind) {
    case 'Integer': case 'Currency': return sql`(case when jsonb_typeof(${json}) = 'number' then ${text}::bigint end)`;
    case 'Date': return sql`(case when ${text} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then ${text}::date end)`;
    case 'Boolean': return sql`(case when jsonb_typeof(${json}) = 'boolean' then ${text}::boolean end)`;
    default: return text;
  }
}

function inferKind(rule: SegmentRule): string {
  const v = Array.isArray(rule.value) ? rule.value[0] : rule.value;
  return typeof v === 'number' ? 'Integer' : typeof v === 'boolean' ? 'Boolean' : 'Text';
}

/** One field condition on the object's own columns (unqualified: it runs in that table's scope). */
function fieldCond(ctx: Ctx, o: ObjectDef, name: string, rule: SegmentRule, defs: CustomFieldDef[] | null, path: string): SQL {
  let c: SQL;
  let fd: FieldDef;
  let label: string;
  if (name.startsWith('Custom.')) {
    const api = name.slice('Custom.'.length);
    if (!o.customFields || !canSee(ctx, o.fields.Custom!)) throw noField(path, `${o.name === 'Account' ? 'Account.' : ''}${name}`);
    const d = defs ? defs.find((x) => x.apiName === api) : undefined;
    if (defs && !d) throw noField(path, `${o.name === 'Account' ? 'Account.' : ''}${name}`);
    const kind = d ? d.kind : inferKind(rule);
    c = customExpr(kind, api);
    fd = { kind: kind as FieldDef['kind'], values: d?.kind === 'Picklist' ? d.options ?? [] : undefined };
    label = `${o.name}.${name}`;
  } else {
    const f = Object.hasOwn(o.fields, name) ? o.fields[name] : undefined;
    // A hidden field is answered exactly like a missing one, so a rule cannot probe hidden values.
    if (!f || !canSee(ctx, f) || f.kind === 'Json' || f.kind === 'IdList') throw noField(path, `${o.name === 'Account' ? 'Account.' : ''}${name}`);
    c = ident(col(name));
    fd = f;
    label = `${o.name}.${name}`;
  }
  const one = (v: unknown): SQL => {
    try {
      const value = fd.kind === 'Picklist' && !fd.values ? coerceAs(label, name, { kind: 'Text' }, v) : coerceAs(label, name, fd, v);
      return param(fd, value);
    } catch (e) {
      if (e instanceof OpsError) throw invalid(e.message, e.hint, { path: `${path ? `${path}.` : ''}value` });
      throw e;
    }
  };
  switch (rule.op) {
    case 'isNull': return sql`${c} is null`;
    case 'notNull': return sql`${c} is not null`;
    case 'eq': return rule.value == null ? sql`${c} is null` : sql`${c} = ${one(rule.value)}`;
    case 'ne': return rule.value == null ? sql`${c} is not null` : sql`${c} is distinct from ${one(rule.value)}`;
    case 'gt': return sql`${c} > ${one(rule.value)}`;
    case 'gte': return sql`${c} >= ${one(rule.value)}`;
    case 'lt': return sql`${c} < ${one(rule.value)}`;
    case 'lte': return sql`${c} <= ${one(rule.value)}`;
    case 'contains': return sql`${c}::text ilike ${'%' + String(rule.value).replace(/[%_\\]/g, '\\$&') + '%'}`;
    case 'in': return sql`${c} in (${sql.join((rule.value as unknown[]).map(one), sql`, `)})`;
    default: throw bad(`${path ? `${path}.` : ''}op`, `use one of ${RULE_OPS.join(', ')}.`);
  }
}

function engagementCond(ctx: Ctx, e: NonNullable<SegmentRule['engagement']>): SQL {
  const since = new Date(ctx.now.getTime() - e.days * 86_400_000).toISOString();
  const email = e.emailId ? sql` and s."email_id" = ${e.emailId}` : sql``;
  if (e.kind === 'sent') {
    return sql`"id" in (select s."contact_id" from ${tbl('Send')} s where s."sent_at" >= ${since}::timestamptz and s."sent_at" <= ${ctx.now.toISOString()}::timestamptz${email})`;
  }
  const types = e.kind === 'none' ? ['Opened', 'Clicked'] : [e.kind === 'opened' ? 'Opened' : 'Clicked'];
  const human = sql`select s."contact_id" from ${tbl('MessageEvent')} m join ${tbl('Send')} s on s."id" = m."send_id"
    where m."type" in (${sql.join(types.map((t) => sql`${t}`), sql`, `)}) and not coalesce(m."is_bot", false) and not coalesce(m."is_machine_open", false)
    and m."occurred_at" >= ${since}::timestamptz and m."occurred_at" <= ${ctx.now.toISOString()}::timestamptz and s."contact_id" is not null${email}`;
  return e.kind === 'none' ? sql`"id" not in (${human})` : sql`"id" in (${human})`;
}

/** A LIKE pattern matching values that start with `v`; `%`, `_` and `\` in `v` match only themselves. */
const likePrefix = (v: string) => `${v.replace(/[%_\\]/g, '\\$&')}%`;

/**
 * At least `minCount` non-bot web events in the `days` before ctx.now, recorded for the contact either by its own
 * ContactId or through a Visitor identified as the contact. Every value is bound; formId and linkId are read from
 * Properties, where the writers (submit, recordWebEvent) store them; `name` is the Name column.
 */
function webCond(ctx: Ctx, r: NonNullable<SegmentRule['web']>, path: string): SQL {
  if (!canRead(ctx, OBJECTS.WebEvent!) || !canRead(ctx, OBJECTS.Visitor!)) {
    throw invalid(`You cannot filter on website activity${path ? ` (at ${path})` : ''}.`, 'Web rules need permission to view marketing data.', { path: join(path, 'web') });
  }
  const m = r.match;
  const since = new Date(ctx.now.getTime() - r.days * 86_400_000).toISOString();
  const conds = [
    sql`(e."contact_id" = "contact"."id" or e."visitor_id" in (select v."visitor_id" from ${tbl('Visitor')} v where v."contact_id" = "contact"."id"))`,
    sql`not coalesce(e."is_bot", false)`,
    sql`e."type" = ${m.type}`,
    sql`e."occurred_at" >= ${since}::timestamptz`,
    sql`e."occurred_at" <= ${ctx.now.toISOString()}::timestamptz`,
  ];
  if (m.name) conds.push(sql`e."name" = ${m.name}`);
  if (m.pathPrefix) conds.push(sql`e."path" like ${likePrefix(m.pathPrefix)}`);
  if (m.formId) conds.push(sql`e."properties" ->> 'formId' = ${m.formId}`);
  if (m.linkId) conds.push(sql`e."properties" ->> 'linkId' = ${m.linkId}`);
  if (m.emailId) conds.push(sql`e."properties" ->> 'emailId' = ${m.emailId}`);
  return sql`(select count(*) from ${tbl('WebEvent')} e where ${sql.join(conds, sql` and `)}) >= ${r.minCount}::int`;
}

/**
 * A score dimension or label. Without modelId: the default model, from the Contact columns. With modelId: that
 * model's ContactScore row. A contact without a score has 0 points and no label.
 */
function scoreCond(ctx: Ctx, r: NonNullable<SegmentRule['score']>, path: string): SQL {
  const refuse = () => invalid(`You cannot filter on lead scores${path ? ` (at ${path})` : ''}.`, 'Score rules need permission to view marketing data.',
    { path: join(path, 'score') });
  const field = 'label' in r ? 'ScoreLabel' : r.dimension === 'fit' ? 'FitScore' : 'EngagementScore';
  let value: SQL;
  if (r.modelId) {
    if (!canRead(ctx, OBJECTS.ContactScore!)) throw refuse();
    const column = 'label' in r ? 'label' : r.dimension === 'fit' ? 'fit' : 'engagement';
    value = sql`(select cs.${ident(column)} from ${tbl('ContactScore')} cs where cs."contact_id" = "contact"."id" and cs."model_id" = ${r.modelId})`;
  } else {
    const f = OBJECTS.Contact!.fields[field];
    if (!f || !canSee(ctx, f)) throw refuse();
    value = sql`"contact".${ident(col(field))}`;
  }
  if ('label' in r) return sql`${value} = ${r.label}`;
  const n = sql`coalesce(${value}, 0)`;
  return r.op === 'gte' ? sql`${n} >= ${r.value}::int` : sql`${n} < ${r.value}::int`;
}

function compileNode(ctx: Ctx, r: SegmentRule, defs: Defs, path: string): SQL {
  if (r.all) return sql`(${sql.join(r.all.map((c, i) => compileNode(ctx, c, defs, `${join(path, 'all')}[${i}]`)), sql` and `)})`;
  if (r.any) return sql`(${sql.join(r.any.map((c, i) => compileNode(ctx, c, defs, `${join(path, 'any')}[${i}]`)), sql` or `)})`;
  if (r.not) return sql`(not ${compileNode(ctx, r.not, defs, join(path, 'not'))})`;
  if (r.inList) {
    return sql`("id" in (select lm."contact_id" from ${tbl('ListMember')} lm where lm."list_id" = ${r.inList} and lm."removed_at" is null))`;
  }
  if (r.engagement) return sql`(${engagementCond(ctx, r.engagement)})`;
  if (r.web) return sql`coalesce((${webCond(ctx, r.web, path)}), false)`;
  if (r.score) return sql`coalesce((${scoreCond(ctx, r.score, path)}), false)`;
  const name = r.field!;
  if (name.startsWith('Account.')) {
    const acc = OBJECTS.Account!;
    if (!canRead(ctx, acc) || !canSee(ctx, OBJECTS.Contact!.fields.AccountId!)) throw noField(path, name);
    const cond = fieldCond(ctx, acc, name.slice('Account.'.length), r, defs?.Account ?? null, path);
    const scope = [sql`not "is_deleted"`, ...rowScope(ctx, acc)];
    // Null-safe so that `not` over an account rule also matches contacts without a matching account.
    return sql`coalesce("account_id" in (select "id" from ${tbl('Account')} where ${sql.join([...scope, cond], sql` and `)}), false)`;
  }
  return sql`coalesce((${fieldCond(ctx, OBJECTS.Contact!, name, r, defs?.Contact ?? null, path)}), false)`;
}

function compile(ctx: Ctx, rules: SegmentRule, defs: Defs): SQL {
  const o = OBJECTS.Contact!;
  assertReadable(ctx, o);
  const clean = validateRules(rules);
  const where = [sql`not "is_deleted"`, ...rowScope(ctx, o), compileNode(ctx, clean, defs, '')];
  return sql`select "id" from ${tbl('Contact')} where ${sql.join(where, sql` and `)}`;
}

/**
 * One parameterised query over contact with the caller's field visibility (same map as query_records); selects contact ids.
 * Every value is a bound parameter. A field the caller cannot see is refused with VALIDATION. Custom field values are
 * typed from the rule value here; use `compileSegmentChecked` to also refuse unknown custom fields.
 */
export function compileSegment(ctx: Ctx, rules: SegmentRule): SQL {
  return compile(ctx, rules, null);
}

/** compileSegment, typed by the active custom field definitions: an unknown `Custom.<ApiName>` is refused. */
export async function compileSegmentChecked(ctx: Ctx, rules: SegmentRule): Promise<SQL> {
  const [contact, account] = await Promise.all([customFieldsFor(ctx, 'Contact'), customFieldsFor(ctx, 'Account')]);
  return compile(ctx, rules, { Contact: contact, Account: account });
}

// ── Services ───────────────────────────────────────────────────────────────────────────────────────

/** Count and a small sample (visible fields only) of the contacts the rules match now. Needs marketing.view. */
export async function previewSegment(ctx: Ctx, input: { rules: SegmentRule; sample?: number }): Promise<{ count: number; sample: Record<string, unknown>[] }> {
  need(ctx, 'marketing.view', 'preview segments');
  const q = await compileSegmentChecked(ctx, input.rules);
  const [{ n }] = (await rows<{ n: number }>(ctx.db, sql`select count(*)::int as n from (${q}) t`)) as [{ n: number }];
  const size = Math.min(Math.max(input.sample ?? 10, 0), 50);
  if (size === 0 || n === 0) return { count: n, sample: [] };
  const ids = (await rows<{ id: string }>(ctx.db, sql`select "id" from (${q}) t order by "id" limit ${size}`)).map((r) => r.id);
  const found = await query(ctx, 'Contact', { fields: ['Name', 'Email', 'AccountId', 'LifecycleStage'], where: [{ field: 'Id', op: 'in', value: ids }], orderBy: [{ field: 'Id' }] });
  return { count: n, sample: found.records };
}

/**
 * Brings SegmentMember in line with the rules at `now` (default ctx.now): leavers get ExitedAt, entrants a new live row.
 * Updates the segment's MemberCount and LastRefreshedAt. Needs marketing.edit; runs as the caller's field visibility.
 */
export async function refreshSegment(ctx: Ctx, segmentId: string, now?: Date): Promise<{ entered: number; exited: number; total: number }> {
  need(ctx, 'marketing.edit', 'refresh segments');
  const at = now ?? ctx.now;
  return withTx({ ...ctx, now: at }, async (tx) => {
    const seg = await get(tx, 'Segment', segmentId);
    const q = await compileSegmentChecked(tx, seg.Rules as SegmentRule);
    const sm = tbl('SegmentMember');
    const leavers = await rows<{ id: string; contact_id: string }>(tx.db, sql`select "id", "contact_id" from ${sm} where "segment_id" = ${seg.Id} and "exited_at" is null
      and "contact_id" not in (${q})`);
    const entrants = await rows<{ id: string }>(tx.db, sql`select t."id" from (${q}) t where t."id" not in
      (select "contact_id" from ${sm} where "segment_id" = ${seg.Id} and "exited_at" is null) order by t."id"`);
    const stamp = at.toISOString();
    const exited = await ledger.update(tx, 'SegmentMember', leavers.map((r) => r.id), { ExitedAt: stamp });
    const added = await ledger.upsert(tx, 'SegmentMember', entrants.map((r) => ({ SegmentId: seg.Id, ContactId: r.id, EnteredAt: stamp })),
      ['SegmentId', 'ContactId'], [], { partial: true });
    const [{ n }] = (await rows<{ n: number }>(tx.db, sql`select count(*)::int as n from ${sm} where "segment_id" = ${seg.Id} and "exited_at" is null`)) as [{ n: number }];
    await update(tx, 'Segment', seg.Id, { MemberCount: n, LastRefreshedAt: stamp }, { system: true });
    if ((leavers.length || entrants.length) && (await segmentsWatchedByAutomations(tx)).has(seg.Id as string)) {
      const signal = (kind: 'segment.entered' | 'segment.exited', contactId: string) => emitSignal(tx, {
        kind, subjectType: 'Contact', subjectId: contactId, contactId, payload: { segmentId: seg.Id }, dedupeKey: `seg:${String(seg.Id)}:${contactId}:${stamp}`, at,
      });
      for (const r of leavers) await signal('segment.exited', r.contact_id);
      for (const r of entrants) await signal('segment.entered', r.id);
    }
    return { entered: added.length, exited, total: n };
  });
}

/**
 * Refreshes every live segment whose LastRefreshedAt is empty or at least RefreshMinutes old at `now` (0 or less: manual
 * only). Each segment runs in its own savepoint, so one bad segment does not stop the rest. Returns the refreshed Ids.
 */
export async function refreshDueSegments(ctx: Ctx, now: Date = ctx.now): Promise<string[]> {
  const due = await rows<{ id: string }>(ctx.db, sql`select "id" from ${tbl('Segment')} where not "is_deleted"
    and coalesce("refresh_minutes", 60) > 0
    and ("last_refreshed_at" is null or "last_refreshed_at" <= ${now.toISOString()}::timestamptz - make_interval(mins => coalesce("refresh_minutes", 60)::int))
    order by "id"`);
  const done: string[] = [];
  for (const { id } of due) {
    try {
      await ctx.db.transaction((t) => refreshSegment({ ...ctx, db: t as unknown as Db, inTx: true, now }, id, now));
      done.push(id);
    } catch (e) {
      console.error(`[mkt.segment.refresh ${ctx.requestId}] segment ${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return done;
}

/** Live contact ids (distinct, sorted) of a segment's or a list's live members, minus live members of the exclude lists. */
export async function audienceContactIds(ctx: Ctx, input: { segmentId?: string; listId?: string; excludeListIds?: string[] }): Promise<string[]> {
  need(ctx, 'marketing.view', 'view audiences');
  if (!!input.segmentId === !!input.listId) throw invalid('Give exactly one of a segment or a list.', 'Pass segmentId or listId.');
  const source = input.segmentId
    ? sql`select "contact_id" from ${tbl('SegmentMember')} where "segment_id" = ${(await get(ctx, 'Segment', input.segmentId)).Id} and "exited_at" is null`
    : sql`select "contact_id" from ${tbl('ListMember')} where "list_id" = ${(await get(ctx, 'List', input.listId!)).Id} and "removed_at" is null`;
  const exclude = [...new Set(input.excludeListIds ?? [])];
  for (const id of exclude) await get(ctx, 'List', id);
  const minus = exclude.length
    ? sql` and c."id" not in (select "contact_id" from ${tbl('ListMember')} where "removed_at" is null and "list_id" in (${sql.join(exclude.map((x) => sql`${x}`), sql`, `)}))`
    : sql``;
  const found = await rows<{ id: string }>(ctx.db, sql`select distinct c."id" from ${tbl('Contact')} c
    where not c."is_deleted" and c."id" in (${source})${minus} order by c."id"`);
  return found.map((r) => r.id);
}

/**
 * Phase 3 (3.6): ids of segments named by a segment.entered or segment.exited trigger of an Active automation; only
 * these emit entry and exit signals. Suppression and goal segments are evaluated by the engine directly and are not
 * included. Internal read: no permission check (it reveals only segment ids).
 */
export async function segmentsWatchedByAutomations(ctx: Ctx): Promise<Set<string>> {
  const found = await rows<{ id: string }>(ctx.db, sql`select distinct t->>'segmentId' as "id" from ${tbl('Automation')} a,
    jsonb_array_elements(case when jsonb_typeof(a."triggers") = 'array' then a."triggers" else '[]'::jsonb end) t
    where a."status" = 'Active' and not a."is_deleted" and t->>'kind' in ('segment.entered', 'segment.exited') and t->>'segmentId' is not null`);
  return new Set(found.map((r) => r.id));
}

// ── Registration ───────────────────────────────────────────────────────────────────────────────────

registerHooks('Segment', {
  async beforeSave(ctx, next: Row) {
    next.Rules = validateRules(next.Rules);
    // Fields the saver cannot see, and unknown custom fields, are refused when the segment is saved, not first at send time.
    await compileSegmentChecked(ctx, next.Rules as SegmentRule);
  },
});

register('mkt.segment.refresh', async (ctx) => { await refreshDueSegments(ctx); });
schedule('mkt.segment.refresh', 15, 'mkt.segment.refresh');

