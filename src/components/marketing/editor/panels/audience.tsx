'use client';

import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui';
import type { AudienceRule, Block, BlockDocument, BlockVariant, BlockVisibility, SubjectVariant } from '@/marketing/types';
import { audienceOptionsAction, type AudienceOptions } from './audience-actions';

/** Phase 7 (#35): content by segment, list or lifecycle stage. Rules are saved with the email version, so a sent email reproduces. */

const REFRESH_NOTE = 'Rules use each segment as of its last refresh. A broadcast refreshes the segments its rules name when it is snapshotted.';

/** Blocks whose content can vary, and the props a variant may change (the rest stays as the block has it). */
const VARIANT_FIELDS: Partial<Record<Block['type'], { key: string; label: string; multiline?: boolean }[]>> = {
  heading: [{ key: 'text', label: 'Heading text' }],
  text: [{ key: 'html', label: 'Text (HTML)', multiline: true }],
  button: [{ key: 'label', label: 'Label' }, { key: 'href', label: 'Link (https, mailto or tel)' }],
  image: [{ key: 'src', label: 'Image URL (https)' }, { key: 'alt', label: 'Alt text' }, { key: 'href', label: 'Link when clicked' }],
  video: [{ key: 'thumbnail', label: 'Thumbnail image URL (https)' }, { key: 'href', label: 'Video link' }, { key: 'alt', label: 'Alt text' }],
  html: [{ key: 'html', label: 'Raw HTML', multiline: true }],
};
/** The footer must reach everyone (unsubscribe), and saved sections are expanded when the version is saved. */
const NO_RULES = new Set<Block['type']>(['footer', 'section']);

let cached: Promise<AudienceOptions | string> | null = null;
/** Segments, lists and lifecycle stages, loaded once per page. A string is the error to show. */
function useAudienceOptions(): AudienceOptions | string | null {
  const [opts, setOpts] = useState<AudienceOptions | string | null>(null);
  useEffect(() => {
    let live = true;
    cached ??= audienceOptionsAction().then((r) => (r.ok ? r.data : r.error.message), () => 'The segments and lists could not be loaded. Try again.');
    void cached.then((o) => { if (live) setOpts(o); if (typeof o === 'string') cached = null; });
    return () => { live = false; };
  }, []);
  return opts;
}

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const emptyRule = (r: AudienceRule | undefined) => !r || (!ids(r.segmentIds).length && !ids(r.listIds).length && !ids(r.lifecycleStages).length);
/** A rule with empty lists dropped (the schema refuses an empty list). */
function cleanRule(r: AudienceRule): AudienceRule {
  return {
    ...(ids(r.segmentIds).length ? { segmentIds: ids(r.segmentIds) } : {}),
    ...(ids(r.listIds).length ? { listIds: ids(r.listIds) } : {}),
    ...(ids(r.lifecycleStages).length ? { lifecycleStages: ids(r.lifecycleStages) } : {}),
  };
}
function nextKey(taken: string[], prefix: string): string {
  let i = taken.length + 1;
  while (taken.includes(`${prefix}${i}`)) i += 1;
  return `${prefix}${i}`;
}

function Checks({ legend, items, selected, onChange, idPrefix }: {
  legend: string; items: { id: string; name: string; note?: string }[]; selected: string[]; onChange: (next: string[]) => void; idPrefix: string;
}) {
  const known = new Set(items.map((i) => i.id));
  const missing = selected.filter((s) => !known.has(s));
  return (
    <fieldset className="min-w-0">
      <legend className="label">{legend}</legend>
      {items.length === 0 && missing.length === 0 && <p className="text-[13px] text-ink-soft">None yet.</p>}
      <ul className="max-h-36 space-y-1 overflow-y-auto pr-1">
        {items.map((i) => (
          <li key={i.id} className="flex items-start gap-2 text-[14px]">
            <input id={`${idPrefix}-${i.id}`} type="checkbox" className="mt-1" checked={selected.includes(i.id)}
              onChange={(e) => onChange(e.target.checked ? [...selected, i.id] : selected.filter((x) => x !== i.id))} />
            <label htmlFor={`${idPrefix}-${i.id}`} className="min-w-0 break-words">{i.name}{i.note && <span className="block text-[12px] text-ink-soft">{i.note}</span>}</label>
          </li>
        ))}
        {missing.map((m) => (
          <li key={m} className="flex items-start gap-2 text-[14px] text-signal">
            <input id={`${idPrefix}-${m}`} type="checkbox" className="mt-1" checked onChange={() => onChange(selected.filter((x) => x !== m))} />
            <label htmlFor={`${idPrefix}-${m}`}>Deleted or not visible to you ({m}). It matches nobody: untick to remove it.</label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

/** Pick segments, lists and lifecycle stages. A contact in any of them matches. */
export function RuleEditor({ rule, onChange, options, idPrefix }: { rule: AudienceRule; onChange: (r: AudienceRule) => void; options: AudienceOptions; idPrefix: string }) {
  const refreshed = (at?: string | null) => (at ? `Last refreshed ${new Date(at).toLocaleString()}` : 'Not refreshed yet');
  return (
    <div className="grid gap-3">
      <Checks legend="Segments" idPrefix={`${idPrefix}-seg`} selected={ids(rule.segmentIds)} onChange={(v) => onChange(cleanRule({ ...rule, segmentIds: v }))}
        items={options.segments.map((s) => ({ id: s.id, name: s.name, note: refreshed(s.lastRefreshedAt) }))} />
      <Checks legend="Lists" idPrefix={`${idPrefix}-lst`} selected={ids(rule.listIds)} onChange={(v) => onChange(cleanRule({ ...rule, listIds: v }))} items={options.lists} />
      <Checks legend="Lifecycle stages" idPrefix={`${idPrefix}-stg`} selected={ids(rule.lifecycleStages)} onChange={(v) => onChange(cleanRule({ ...rule, lifecycleStages: v }))}
        items={options.stages.map((s) => ({ id: s, name: s }))} />
      {emptyRule(rule) && <p role="alert" className="text-[13px] text-signal">Pick at least one segment, list or lifecycle stage.</p>}
    </div>
  );
}

function OptionsGate({ opts, children }: { opts: AudienceOptions | string | null; children: (o: AudienceOptions) => React.ReactNode }) {
  if (opts === null) return <p className="text-[13px] text-ink-soft" role="status">Loading segments and lists…</p>;
  if (typeof opts === 'string') return <p role="alert" className="text-[13px] text-signal">{opts}</p>;
  return <>{children(opts)}</>;
}

/**
 * Inspector section: show or hide the block by audience, and its variants (ordered, first match wins, others see the
 * block's own content). Every change calls onChange with the whole block; legacy showFor and hideFor become visibility.
 */
export function AudienceSection({ block, onChange, disabled }: { block: Block; onChange: (b: Block) => void; disabled?: boolean }) {
  const opts = useAudienceOptions();
  if (NO_RULES.has(block.type)) {
    return <p className="text-[13px] text-ink-soft">{block.type === 'footer' ? 'The footer goes to everyone: it carries the unsubscribe link.' : 'Saved sections cannot vary by audience. Set rules on the blocks inside.'}</p>;
  }
  const vis: BlockVisibility = block.visibility ?? {
    ...(block.showFor ? { show: { segmentIds: [block.showFor] } } : {}), ...(block.hideFor ? { hide: { segmentIds: [block.hideFor] } } : {}),
  };
  const setVis = (next: BlockVisibility) => {
    const nb: Block = { ...block };
    delete nb.showFor;
    delete nb.hideFor;
    if (next.show || next.hide) nb.visibility = next; else delete nb.visibility;
    onChange(nb);
  };
  const variants = block.variants ?? [];
  const setVariants = (next: BlockVariant[]) => {
    const nb: Block = { ...block };
    if (next.length) nb.variants = next; else delete nb.variants;
    onChange(nb);
  };
  const fields = VARIANT_FIELDS[block.type];
  const move = (i: number, d: -1 | 1) => {
    const next = [...variants];
    const [x] = next.splice(i, 1);
    next.splice(i + d, 0, x!);
    setVariants(next);
  };

  return (
    <section aria-labelledby="aud-h" className="space-y-3 border-t border-rule pt-4">
      <h3 id="aud-h" className="text-[15px] font-bold">Visibility and variants</h3>
      <p className="text-[13px] text-ink-soft">{REFRESH_NOTE}</p>
      <OptionsGate opts={opts}>{(o) => (
        <>
          {(['show', 'hide'] as const).map((k) => (
            <div key={k} className="space-y-2">
              <div className="flex items-center gap-2">
                <input id={`aud-${k}`} type="checkbox" disabled={disabled} checked={!!vis[k]}
                  onChange={(e) => setVis({ ...vis, [k]: e.target.checked ? {} : undefined })} />
                <label htmlFor={`aud-${k}`} className="text-[14px] font-semibold">{k === 'show' ? 'Only show to' : 'Hide from'}</label>
              </div>
              {vis[k] && <RuleEditor idPrefix={`aud-${k}`} rule={vis[k]!} options={o} onChange={(r) => setVis({ ...vis, [k]: r })} />}
            </div>
          ))}
          {fields ? (
            <div className="space-y-3">
              <h4 className="text-[14px] font-semibold">Variants</h4>
              <p className="text-[13px] text-ink-soft">Checked in order; the first that matches is used. Everyone else sees the block as it is above.</p>
              <ol className="space-y-3">
                {variants.map((v, i) => (
                  <li key={v.key} className="space-y-2 rounded-md border border-rule p-3">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="mr-auto text-[14px] font-semibold">Variant {i + 1}</span>
                      <Button size="sm" variant="ghost" disabled={disabled || i === 0} onClick={() => move(i, -1)} aria-label={`Move variant ${i + 1} up`}><ArrowUp className="size-4" aria-hidden /></Button>
                      <Button size="sm" variant="ghost" disabled={disabled || i === variants.length - 1} onClick={() => move(i, 1)} aria-label={`Move variant ${i + 1} down`}><ArrowDown className="size-4" aria-hidden /></Button>
                      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setVariants(variants.filter((_, j) => j !== i))} aria-label={`Remove variant ${i + 1}`}><Trash2 className="size-4" aria-hidden /></Button>
                    </div>
                    <RuleEditor idPrefix={`var-${v.key}`} rule={v.when} options={o} onChange={(r) => setVariants(variants.map((x, j) => (j === i ? { ...x, when: r } : x)))} />
                    {fields.map((f) => {
                      const id = `var-${v.key}-${f.key}`;
                      const val = v.props[f.key] == null ? '' : String(v.props[f.key]);
                      const set = (s: string) => {
                        const props = { ...v.props };
                        if (s === '') delete props[f.key]; else props[f.key] = s;
                        setVariants(variants.map((x, j) => (j === i ? { ...x, props } : x)));
                      };
                      return (
                        <div key={f.key}>
                          <label className="label" htmlFor={id}>{f.label}</label>
                          {f.multiline
                            ? <textarea id={id} className="field min-h-24 font-mono text-[13px]" value={val} disabled={disabled} onChange={(e) => set(e.target.value)} placeholder={String(block.props[f.key] ?? '')} />
                            : <input id={id} className="field" value={val} disabled={disabled} onChange={(e) => set(e.target.value)} placeholder={String(block.props[f.key] ?? '')} autoComplete="off" />}
                        </div>
                      );
                    })}
                    <p className="text-[12px] text-ink-soft">Leave a field empty to keep the block&apos;s own value.</p>
                  </li>
                ))}
              </ol>
              <Button size="sm" disabled={disabled || variants.length >= 20}
                onClick={() => setVariants([...variants, { key: nextKey(variants.map((v) => v.key), 'v'), when: {}, props: {} }])}>Add variant</Button>
            </div>
          ) : null}
        </>
      )}</OptionsGate>
    </section>
  );
}

/** Smart subject: alternative subject lines by audience, first match wins, the main subject otherwise. Edits doc.subjectVariants. */
export function SmartSubject({ doc, onChange, disabled }: { doc: BlockDocument; onChange: (d: BlockDocument) => void; disabled?: boolean }) {
  const opts = useAudienceOptions();
  const [open, setOpen] = useState(!!doc.subjectVariants?.length);
  const list = doc.subjectVariants ?? [];
  const set = (next: SubjectVariant[]) => {
    const d: BlockDocument = { ...doc };
    if (next.length) d.subjectVariants = next; else delete d.subjectVariants;
    onChange(d);
  };
  return (
    <div className="rounded-lg border border-rule bg-surface p-3">
      <button type="button" className="text-[14px] font-semibold underline" aria-expanded={open} aria-controls="smart-subject" onClick={() => setOpen(!open)}>
        Smart subject{list.length ? ` (${list.length})` : ''}
      </button>
      {open && (
        <div id="smart-subject" className="mt-2 space-y-3">
          <p className="text-[13px] text-ink-soft">A different subject for people in a segment, list or lifecycle stage. Checked in order; the first that matches is used, everyone else gets the subject above. {REFRESH_NOTE}</p>
          <OptionsGate opts={opts}>{(o) => (
            <>
              <ol className="grid gap-3 md:grid-cols-2">
                {list.map((v, i) => (
                  <li key={v.key} className="space-y-2 rounded-md border border-rule p-3">
                    <div className="flex items-center">
                      <span className="mr-auto text-[14px] font-semibold">Subject {i + 1}</span>
                      <Button size="sm" variant="ghost" disabled={disabled} onClick={() => set(list.filter((_, j) => j !== i))} aria-label={`Remove subject ${i + 1}`}><Trash2 className="size-4" aria-hidden /></Button>
                    </div>
                    <div>
                      <label className="label" htmlFor={`ss-${v.key}-subject`}>Subject</label>
                      <input id={`ss-${v.key}-subject`} className="field" value={v.subject} disabled={disabled} onChange={(e) => set(list.map((x, j) => (j === i ? { ...x, subject: e.target.value } : x)))} />
                    </div>
                    <div>
                      <label className="label" htmlFor={`ss-${v.key}-preview`}>Preview text (optional)</label>
                      <input id={`ss-${v.key}-preview`} className="field" value={v.previewText ?? ''} disabled={disabled}
                        onChange={(e) => set(list.map((x, j) => {
                          if (j !== i) return x;
                          const n: SubjectVariant = { ...x };
                          if (e.target.value) n.previewText = e.target.value; else delete n.previewText;
                          return n;
                        }))} />
                    </div>
                    <RuleEditor idPrefix={`ss-${v.key}`} rule={v.when} options={o} onChange={(r) => set(list.map((x, j) => (j === i ? { ...x, when: r } : x)))} />
                  </li>
                ))}
              </ol>
              <Button size="sm" disabled={disabled || list.length >= 20} onClick={() => set([...list, { key: nextKey(list.map((v) => v.key), 's'), when: {}, subject: '' }])}>Add a subject</Button>
            </>
          )}</OptionsGate>
        </div>
      )}
    </div>
  );
}
