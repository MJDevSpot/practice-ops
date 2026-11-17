'use client';

import { Braces } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui';
import type { TokenDef } from '@/marketing/types';
import { tokenOptionsAction, type TokenOptions } from './token-actions';

const GROUPS: TokenDef['group'][] = ['Contact', 'Company', 'Deal', 'Sender'];
const MAX = 100;

/** Why a fallback cannot be used, in a sentence; null when it can. Mirrors tokens-catalog.fallbackProblem (the server checks again). */
export function fallbackIssue(v: string): string | null {
  const t = v.trim();
  if (!t) return 'Type a fallback, such as "there".';
  if ([...t].length > MAX) return `A fallback is at most ${MAX} characters.`;
  if (/[\u0000-\u001f\u007f]/.test(t)) return 'A fallback cannot contain line breaks.';
  if (/[<>{}]/.test(t)) return 'A fallback is plain text: no < > { or }.';
  if (/["\\]/.test(t)) return 'A fallback cannot contain double quotes or backslashes.';
  return null;
}

/** The Liquid a picked token inserts: always with an inline fallback. */
export const tokenText = (path: string, fallback: string) => `{{ ${path} | default: "${fallback.trim()}" }}`;

let cache: Promise<Awaited<ReturnType<typeof tokenOptionsAction>>> | null = null;
const load = () => (cache ??= tokenOptionsAction().then((r) => { if (!r.ok) cache = null; return r; }));

/**
 * Phase 7 (#36): "Insert token". Lists the tokens the person may use, grouped Contact, Company, Deal and Sender, then asks
 * for a fallback (prefilled with the default from marketing settings) and inserts `{{ path | default: "…" }}`.
 */
export function TokenPicker({ onInsert, disabled, compact, label = 'Insert token' }: {
  onInsert: (text: string) => void; disabled?: boolean; compact?: boolean; label?: string;
}) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [opts, setOpts] = useState<TokenOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<TokenDef | null>(null);
  const [fallback, setFallback] = useState('');
  const [touched, setTouched] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const fbRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || opts) return;
    let live = true;
    void load().then((r) => { if (!live) return; if (r.ok) setOpts(r.data); else setError(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`); });
    return () => { live = false; };
  }, [open, opts]);
  useEffect(() => { if (picked) fbRef.current?.focus(); }, [picked]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) { setOpen(false); setPicked(null); setQ(''); setTouched(false); setError(null); }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  function close() { setOpen(false); setPicked(null); setQ(''); setTouched(false); setError(null); }
  function pick(t: TokenDef) { setPicked(t); setFallback(opts?.defaults[t.path] ?? ''); setTouched(false); }
  const issue = fallbackIssue(fallback);
  function insert() {
    setTouched(true);
    if (!picked || issue) return;
    onInsert(tokenText(picked.path, fallback));
    close();
  }

  const needle = q.trim().toLowerCase();
  const shown = (opts?.tokens ?? []).filter((t) => !needle || t.label.toLowerCase().includes(needle) || t.path.toLowerCase().includes(needle));

  return (
    <div ref={wrap} className="relative inline-block" onKeyDown={(e) => { if (e.key === 'Escape' && open) { e.stopPropagation(); close(); } }}>
      {compact ? (
        <button type="button" aria-label={label} title={label} aria-expanded={open} aria-controls={`${uid}-panel`} disabled={disabled}
          onMouseDown={(e) => e.preventDefault()} onClick={() => (open ? close() : setOpen(true))}
          className={`flex size-7 items-center justify-center rounded disabled:opacity-50 ${open ? 'bg-navy text-white' : 'hover:bg-ink/[0.08]'}`}>
          <Braces className="size-4" aria-hidden />
        </button>
      ) : (
        <Button type="button" size="sm" aria-expanded={open} aria-controls={`${uid}-panel`} disabled={disabled} onClick={() => (open ? close() : setOpen(true))}>
          <Braces className="size-4" aria-hidden />{label}
        </Button>
      )}
      {open && (
        <div id={`${uid}-panel`} role="dialog" aria-label={picked ? `Fallback for ${picked.label}` : 'Choose a token'}
          className="absolute left-0 z-30 mt-1 grid w-[min(20rem,calc(100vw-2rem))] gap-2 rounded-lg border border-rule bg-surface p-3 text-[14px] shadow-card">
          {error && <p role="alert" className="rounded bg-signal-wash px-2 py-1 text-[13px] text-signal">{error}</p>}
          {!error && !opts && <p role="status" className="text-[13px] text-ink-soft">Loading tokens…</p>}
          {opts && !picked && (
            <>
              <div>
                <label className="label" htmlFor={`${uid}-q`}>Find a field</label>
                <input id={`${uid}-q`} className="field" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" autoFocus />
              </div>
              <div className="max-h-64 overflow-y-auto">
                {shown.length === 0 && <p className="text-[13px] text-ink-soft">{opts.tokens.length ? 'No field matches.' : 'There are no fields you can use.'}</p>}
                {GROUPS.map((g) => {
                  const items = shown.filter((t) => t.group === g);
                  if (!items.length) return null;
                  return (
                    <div key={g} role="group" aria-labelledby={`${uid}-g-${g}`} className="mb-2">
                      <p id={`${uid}-g-${g}`} className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-ink-soft">{g}</p>
                      <ul className="grid gap-0.5">
                        {items.map((t) => (
                          <li key={t.path}>
                            <button type="button" onClick={() => pick(t)}
                              className="flex min-h-9 w-full items-center justify-between gap-2 rounded px-2 text-left hover:bg-ink/[0.06] focus-visible:outline focus-visible:outline-2 focus-visible:outline-navy">
                              <span>{t.label}{t.custom ? <span className="ml-1 text-[12px] text-ink-soft">(custom)</span> : null}</span>
                              {opts.defaults[t.path] !== undefined && <span className="truncate text-[12px] text-ink-soft">default set</span>}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            </>
          )}
          {opts && picked && (
            <form className="grid gap-2" onSubmit={(e) => { e.preventDefault(); insert(); }}>
              <p className="text-[13px]"><span className="font-semibold">{picked.group}: {picked.label}</span></p>
              <div>
                <label className="label" htmlFor={`${uid}-fb`}>Fallback when it is blank</label>
                <input id={`${uid}-fb`} ref={fbRef} className="field" value={fallback} maxLength={MAX} autoComplete="off" required
                  aria-invalid={touched && issue ? true : undefined} aria-describedby={`${uid}-fb-h`}
                  onChange={(e) => setFallback(e.target.value)} />
                <p id={`${uid}-fb-h`} className={`mt-1 text-[13px] ${touched && issue ? 'text-signal' : 'text-ink-soft'}`} role={touched && issue ? 'alert' : undefined}>
                  {touched && issue ? issue : `Plain text, up to ${MAX} characters. Shown to anyone without a value.`}
                </p>
              </div>
              <div className="flex gap-2">
                <Button type="submit" variant="primary" size="sm">Insert</Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setPicked(null)}>Back</Button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
