'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Card } from '@/components/ui';
import { countSegments } from '@/marketing/sms-segments';

/** The merge fields a text may use (the Phase 2 allow-list without the link tokens: texts add their own opt-out text and links). */
export const TEXT_MERGE_FIELDS = {
  contact: ['FirstName', 'LastName', 'Name', 'Email', 'Title', 'TimeZone'],
  account: ['Name', 'Domain'],
  deal: ['Name', 'CloseDate', 'NextStep'],
  sender: ['Name', 'FirstName', 'LastName', 'Email', 'Title'],
} as const;

/** What the preview service returns. */
export interface TextPreviewData { body: string; count: { encoding: 'Gsm7' | 'Ucs2'; chars: number; segments: number; perSegment: number; unicodeChars: string[] }; warnings: string[] }
export type PreviewCall = (input: { body?: string; templateId?: string; contactId?: string }) => Promise<
  { ok: true; data: TextPreviewData } | { ok: false; error: { code: string; message: string; hint?: string } }
>;
export interface ContactChoice { id: string; name: string }

/** Merge variables in a body that texts do not offer, such as `contact.Nope`. */
export function unknownMergeFields(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/\{\{-?\s*([A-Za-z_]\w*(?:\.\w+)*)/g)) {
    const [root, field, ...rest] = m[1]!.split('.');
    const allowed = (TEXT_MERGE_FIELDS as Record<string, readonly string[]>)[root!];
    if ((!allowed || !field || rest.length || !allowed.includes(field)) && !out.includes(m[1]!)) out.push(m[1]!);
  }
  return out;
}

/** The rendered text for sample values or a chosen contact, with the final segment count (prefix and opt-out text included) and warnings. */
export function TextPreviewPanel({ body, templateId, contacts, preview, maxSegments }: {
  body?: string; templateId?: string; contacts: ContactChoice[]; preview: PreviewCall; maxSegments: number;
}) {
  const id = useId();
  const [contactId, setContactId] = useState('');
  const [data, setData] = useState<TextPreviewData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const empty = !templateId && !(body ?? '').trim();
  useEffect(() => {
    if (empty) return;
    let stale = false;
    const t = setTimeout(async () => {
      const r = await preview({ ...(templateId ? { templateId } : { body }), contactId: contactId || undefined });
      if (stale) return;
      if (r.ok) { setData(r.data); setProblem(null); } else { setData(null); setProblem(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`); }
    }, 350);
    return () => { stale = true; clearTimeout(t); };
  }, [body, templateId, contactId, preview, empty]);
  return (
    <Card className="p-4" aria-live="polite">
      <div className="mb-2 flex flex-wrap items-end justify-between gap-3">
        <h3 className="text-[17px] text-ink">Preview</h3>
        <div className="min-w-[200px]">
          <label className="label" htmlFor={`${id}-c`}>Show it for</label>
          <select id={`${id}-c`} className="field" value={contactId} onChange={(e) => setContactId(e.target.value)}>
            <option value="">Sample contact (Alex Rivera)</option>
            {contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
      </div>
      {!empty && problem && <p role="alert" className="text-[15px] text-signal">{problem}</p>}
      {(empty || (!problem && !data)) && <p className="text-[15px] text-ink-soft">Write a message to see it here.</p>}
      {!empty && data && (
        <>
          <p className="whitespace-pre-wrap rounded-lg bg-cloud p-3 text-[15px] text-ink" data-testid="text-preview">{data.body}</p>
          <p className="mt-2 text-[13px] text-ink-soft">
            <span className="num">{data.count.chars}</span> characters, <span className="num">{data.count.segments}</span> of {maxSegments} segments allowed,{' '}
            {data.count.encoding === 'Gsm7' ? 'standard characters (160 per segment)' : `special characters (${data.count.perSegment} per segment)`}. Includes the brand prefix and opt-out text.
          </p>
          {data.warnings.length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-[14px] text-signal" role="alert">{data.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
          )}
        </>
      )}
    </Card>
  );
}

/**
 * The text editor: a body box, a merge-field picker, a live segment count and encoding, warnings (unknown merge fields, too many
 * segments, characters outside the standard set) and a preview for sample values or a chosen contact. Controlled: the caller keeps the body.
 */
export function TextComposer({ value, onChange, disabled, maxSegments, contacts, preview, label = 'Message' }: {
  value: string; onChange: (next: string) => void; disabled?: boolean; maxSegments: number; contacts: ContactChoice[]; preview: PreviewCall; label?: string;
}) {
  const id = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  const count = countSegments(value);
  const unknown = unknownMergeFields(value);
  const over = count.segments > maxSegments;

  const insert = (token: string) => {
    if (!token) return;
    const el = ref.current;
    const at = el ? [el.selectionStart, el.selectionEnd] : [value.length, value.length];
    const tag = `{{${token}}}`;
    onChange(`${value.slice(0, at[0])}${tag}${value.slice(at[1])}`);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at[0]! + tag.length, at[0]! + tag.length); });
  };

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div>
        <div className="mb-1 flex flex-wrap items-end justify-between gap-3">
          <label className="label" htmlFor={`${id}-body`}>{label}</label>
          {!disabled && (
            <div>
              <label className="sr-only" htmlFor={`${id}-merge`}>Insert a merge field</label>
              <select id={`${id}-merge`} className="field" value="" onChange={(e) => insert(e.target.value)}>
                <option value="">Insert merge field…</option>
                {Object.entries(TEXT_MERGE_FIELDS).map(([root, fields]) => (
                  <optgroup key={root} label={root}>{fields.map((f) => <option key={f} value={`${root}.${f}`}>{`${root}.${f}`}</option>)}</optgroup>
                ))}
              </select>
            </div>
          )}
        </div>
        <textarea id={`${id}-body`} ref={ref} className="field h-auto" rows={8} maxLength={1600} disabled={disabled} value={value} onChange={(e) => onChange(e.target.value)} aria-describedby={`${id}-count`} />
        <p id={`${id}-count`} className={`mt-1 text-[13px] ${over ? 'text-signal' : 'text-ink-soft'}`} data-testid="segment-count">
          <span className="num">{count.chars}</span> characters, <span className="num">{count.segments}</span> of {maxSegments} segments allowed ·{' '}
          {count.encoding === 'Gsm7' ? 'Standard characters, 160 per segment' : `Special characters, ${count.perSegment} per segment`}. The brand prefix, opt-out text and short links add to this.
        </p>
        {(unknown.length > 0 || over || count.encoding === 'Ucs2') && (
          <ul className="mt-2 list-disc pl-5 text-[14px] text-signal" role="alert">
            {unknown.map((u) => <li key={u}>The merge field &ldquo;{u}&rdquo; is not available in texts and will be empty.</li>)}
            {over && <li>This text is {count.segments} segments and the limit is {maxSegments}. Shorten it.</li>}
            {count.encoding === 'Ucs2' && (
              <li>These characters switch the text to {count.perSegment} per segment: <span className="font-mono">{count.unicodeChars.join(' ')}</span></li>
            )}
          </ul>
        )}
      </div>
      <TextPreviewPanel body={value} contacts={contacts} preview={preview} maxSegments={maxSegments} />
    </div>
  );
}
