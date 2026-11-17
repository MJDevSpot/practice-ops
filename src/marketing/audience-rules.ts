/**
 * Phase 7 (#35, package B.4): dynamic content. Rules on blocks and the subject are resolved per recipient from
 * membership rows read at send time (segment_member, list_member, Contact.LifecycleStage), never by re-running a
 * segment. Contract: docs/build/contract/marketing-usability.md.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db } from '../db/client';
import type { Ctx } from '../platform/context';
import type { AudienceRule, Block, BlockDocument, BlockVisibility } from './types';

export interface AudienceFacts { segmentIds: Set<string>; listIds: Set<string>; lifecycleStage: string | null }

const CHUNK = 5000;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : []);
const idsParam = (ids: string[]) => sql`any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))`;

/** A block's visibility with the legacy `showFor`/`hideFor` (one segment id each) folded in. Undefined when it has none. */
export function visibilityOf(b: Block): BlockVisibility | undefined {
  const v = b.visibility;
  const show = v?.show ?? (typeof b.showFor === 'string' && b.showFor ? { segmentIds: [b.showFor] } : undefined);
  const hide = v?.hide ?? (typeof b.hideFor === 'string' && b.hideFor ? { segmentIds: [b.hideFor] } : undefined);
  if (!show && !hide) return undefined;
  return { ...(show ? { show } : {}), ...(hide ? { hide } : {}) };
}

/** Every rule in the document: block visibility (legacy included), block variants and subject variants. */
export function rulesOf(doc: BlockDocument): AudienceRule[] {
  const out: AudienceRule[] = [];
  for (const b of Object.values(doc?.blocks ?? {})) {
    if (!b) continue;
    const v = visibilityOf(b);
    if (v?.show) out.push(v.show);
    if (v?.hide) out.push(v.hide);
    for (const x of Array.isArray(b.variants) ? b.variants : []) if (x?.when) out.push(x.when);
  }
  for (const s of Array.isArray(doc?.subjectVariants) ? doc.subjectVariants : []) if (s?.when) out.push(s.when);
  return out;
}

/** True when the document carries any audience rule (it then varies by recipient). */
export function hasRules(doc: BlockDocument | null | undefined): boolean {
  return !!doc && typeof doc === 'object' && rulesOf(doc).length > 0;
}

/** The distinct segment ids, list ids and lifecycle stages the document's rules name. */
export function namedAudiences(doc: BlockDocument): { segmentIds: string[]; listIds: string[]; lifecycleStages: string[] } {
  const seg = new Set<string>(), lst = new Set<string>(), stg = new Set<string>();
  for (const r of rulesOf(doc)) {
    for (const x of strings(r.segmentIds)) seg.add(x);
    for (const x of strings(r.listIds)) lst.add(x);
    for (const x of strings(r.lifecycleStages)) stg.add(x);
  }
  return { segmentIds: [...seg].sort(), listIds: [...lst].sort(), lifecycleStages: [...stg].sort() };
}

/**
 * Facts for each contact, one query per kind, only for the segments, lists and stages the document names. Only live
 * member rows of live segments and lists count (a deleted segment or list matches nobody). Every asked contact gets an entry.
 */
export async function audienceFacts(ctx: Ctx, contactIds: string[], doc: BlockDocument): Promise<Map<string, AudienceFacts>> {
  const out = new Map<string, AudienceFacts>();
  const ids = [...new Set(contactIds.filter((x) => typeof x === 'string' && x))];
  for (const id of ids) out.set(id, { segmentIds: new Set(), listIds: new Set(), lifecycleStage: null });
  if (!ids.length) return out;
  const named = namedAudiences(doc);
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    if (named.segmentIds.length) {
      for (const r of await rows<{ c: string; s: string }>(ctx.db, sql`select m."contact_id" as "c", m."segment_id" as "s" from "segment_member" m
        join "segment" s on s."id" = m."segment_id" and not s."is_deleted"
        where m."exited_at" is null and m."segment_id" = ${idsParam(named.segmentIds)} and m."contact_id" = ${idsParam(part)}`)) {
        out.get(r.c)?.segmentIds.add(r.s);
      }
    }
    if (named.listIds.length) {
      for (const r of await rows<{ c: string; l: string }>(ctx.db, sql`select m."contact_id" as "c", m."list_id" as "l" from "list_member" m
        join "list" l on l."id" = m."list_id" and not l."is_deleted"
        where m."removed_at" is null and m."list_id" = ${idsParam(named.listIds)} and m."contact_id" = ${idsParam(part)}`)) {
        out.get(r.c)?.listIds.add(r.l);
      }
    }
    if (named.lifecycleStages.length) {
      for (const r of await rows<{ c: string; st: string | null }>(ctx.db, sql`select "id" as "c", "lifecycle_stage" as "st" from "contact"
        where not "is_deleted" and "id" = ${idsParam(part)}`)) {
        const f = out.get(r.c);
        if (f) f.lifecycleStage = r.st ?? null;
      }
    }
  }
  return out;
}

/**
 * True when the facts satisfy the rule; an undefined rule matches; empty arrays never match. A rule matches a contact
 * in any of its segments, any of its lists, or at any of its lifecycle stages.
 */
export function matches(rule: AudienceRule | undefined, f: AudienceFacts): boolean {
  if (rule === undefined) return true;
  if (!rule || typeof rule !== 'object') return false;
  if (strings(rule.segmentIds).some((s) => f.segmentIds.has(s))) return true;
  if (strings(rule.listIds).some((l) => f.listIds.has(l))) return true;
  return f.lifecycleStage != null && strings(rule.lifecycleStages).includes(f.lifecycleStage);
}

/** Shown when the show rule (if any) matches and the hide rule (if any) does not. */
function shown(b: Block, f: AudienceFacts): boolean {
  const v = visibilityOf(b);
  if (!v) return true;
  return (v.show === undefined || matches(v.show, f)) && !(v.hide !== undefined && matches(v.hide, f));
}

/**
 * The document as this recipient sees it, the smart subject if any, and a key equal for equal outcomes (render cache).
 * Hidden blocks are removed from the root, from columns and from the block map (a hidden columns block takes its children).
 * The first matching variant's props are laid over the block's own; with no match the block keeps its own props.
 * When nothing is hidden and no variant applies, `doc` is the very object passed in.
 */
export function resolveDocument(doc: BlockDocument, f: AudienceFacts): { doc: BlockDocument; subject?: string; previewText?: string; key: string } {
  const hidden = new Set<string>();
  const chosen: [string, string][] = [];
  const blocks = doc.blocks ?? {};
  for (const [id, b] of Object.entries(blocks)) {
    if (!b) continue;
    if (!shown(b, f)) { hidden.add(id); continue; }
    const v = (Array.isArray(b.variants) ? b.variants : []).find((x) => x && matches(x.when, f));
    if (v) chosen.push([id, String(v.key)]);
  }
  // Children of a hidden columns block go with it.
  for (const id of [...hidden]) for (const col of blocks[id]?.columns ?? []) for (const cid of col) hidden.add(cid);
  const sv = (Array.isArray(doc.subjectVariants) ? doc.subjectVariants : []).find((x) => x && matches(x.when, f));
  const subjectPart = sv ? { subject: sv.subject, ...(sv.previewText !== undefined ? { previewText: sv.previewText } : {}) } : {};
  if (!hidden.size && !chosen.length) return { doc, ...subjectPart, key: sv ? `s:${sv.key}` : 'default' };

  const variantOf = new Map(chosen);
  const next: Record<string, Block> = {};
  for (const [id, b] of Object.entries(blocks)) {
    if (!b || hidden.has(id)) continue;
    let nb: Block = b;
    const vk = variantOf.get(id);
    if (vk !== undefined) nb = { ...nb, props: { ...b.props, ...b.variants!.find((x) => String(x.key) === vk)!.props } };
    if (nb.columns) nb = { ...nb, columns: nb.columns.map((col) => col.filter((cid) => !hidden.has(cid))) };
    next[id] = nb;
  }
  const resolved: BlockDocument = { ...doc, root: doc.root.filter((id) => !hidden.has(id)), blocks: next };
  const sig = JSON.stringify({ h: [...hidden].sort(), v: chosen.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), s: sv?.key ?? null });
  return { doc: resolved, ...subjectPart, key: `r:${createHash('sha256').update(sig).digest('hex').slice(0, 24)}` };
}

/**
 * R2: refreshes the live segments named by the content rules of these email versions, each in its own savepoint, so a
 * broadcast resolves its content against membership as of its snapshot. A segment that fails to refresh keeps its last
 * membership (logged). Returns the refreshed segment ids.
 */
export async function refreshContentSegments(ctx: Ctx, versionIds: string[]): Promise<string[]> {
  const ids = [...new Set(versionIds.filter((x) => typeof x === 'string' && x))];
  if (!ids.length) return [];
  const docs = await rows<{ d: BlockDocument | null }>(ctx.db, sql`select "document" as "d" from "email_version" where "id" = ${idsParam(ids)}`);
  const segs = new Set<string>();
  for (const { d } of docs) if (d && typeof d === 'object' && d.blocks) for (const s of namedAudiences(d).segmentIds) segs.add(s);
  if (!segs.size) return [];
  const live = await rows<{ id: string }>(ctx.db, sql`select "id" from "segment" where not "is_deleted" and "id" = ${idsParam([...segs])} order by "id"`);
  const { refreshSegment } = await import('./segments');
  const done: string[] = [];
  for (const { id } of live) {
    try {
      await ctx.db.transaction((t) => refreshSegment({ ...ctx, db: t as unknown as Db, inTx: true }, id, ctx.now));
      done.push(id);
    } catch (e) {
      console.error(`[mkt.audience-rules ${ctx.requestId}] segment ${id}: refresh before snapshot failed (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return done;
}
