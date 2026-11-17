'use client';

import { Trash2 } from 'lucide-react';
import { useEffect, useId, useState, useTransition } from 'react';
import { saveTokenDefaultsAction, tokenOptionsAction, type TokenOptions } from '@/components/marketing/editor/bar/token-actions';
import { fallbackIssue } from '@/components/marketing/editor/bar/token-picker';
import { Button, Card } from '@/components/ui';

const GROUPS = ['Contact', 'Company', 'Deal', 'Sender'] as const;
type Say = { tone: 'ok' | 'error'; text: string } | null;

/**
 * Phase 7 (#36): a default fallback per token. A token in a marketing email with neither an inline fallback nor a default
 * here blocks the send in the pre-send checks. Each default is plain text, at most 100 characters.
 */
export function MergeDefaultsSection() {
  const uid = useId();
  const [opts, setOpts] = useState<TokenOptions | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rows, setRows] = useState<{ path: string; value: string }[]>([]);
  const [addPath, setAddPath] = useState('');
  const [say, setSay] = useState<Say>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    let live = true;
    void tokenOptionsAction().then((r) => {
      if (!live) return;
      if (!r.ok) { setLoadError(r.error.message); return; }
      setOpts(r.data);
      setRows(Object.entries(r.data.defaults).map(([path, value]) => ({ path, value })));
    });
    return () => { live = false; };
  }, []);

  const labelOf = (path: string) => {
    const t = opts?.tokens.find((x) => x.path === path);
    return t ? `${t.group}: ${t.label}` : path;
  };
  const used = new Set(rows.map((r) => r.path));
  const free = (opts?.tokens ?? []).filter((t) => !used.has(t.path));
  const issues = rows.map((r) => fallbackIssue(r.value));

  function save() {
    setSay(null);
    if (issues.some(Boolean)) { setSay({ tone: 'error', text: 'Fix the defaults marked below, then save.' }); return; }
    start(async () => {
      const r = await saveTokenDefaultsAction(Object.fromEntries(rows.map((x) => [x.path, x.value.trim()])));
      if (r.ok) { setRows(Object.entries(r.data).map(([path, value]) => ({ path, value }))); setSay({ tone: 'ok', text: 'Default fallbacks saved.' }); }
      else setSay({ tone: 'error', text: `${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}` });
    });
  }

  return (
    <section aria-labelledby={`${uid}-h`} className="mt-6">
      <h3 id={`${uid}-h`} className="text-[17px] text-ink">Default fallbacks for tokens</h3>
      <p className="mb-3 text-[15px] text-ink-soft">
        Used when a token has no fallback of its own and the person has no value. A marketing email with a token that has neither cannot be sent.
      </p>
      <Card className="grid gap-3 p-5">
        {loadError && <p role="alert" className="rounded bg-signal-wash px-3 py-2 text-[13px] text-signal">{loadError}</p>}
        {!loadError && !opts && <p role="status" className="text-[13px] text-ink-soft">Loading tokens…</p>}
        {opts && (
          <>
            {rows.length === 0
              ? <p className="text-[14px] text-ink-soft">No defaults yet. Add one below, or give each token a fallback when you insert it.</p>
              : (
                <ul className="grid gap-2">
                  {rows.map((r, i) => (
                    <li key={r.path} className="grid gap-1 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] sm:items-start sm:gap-3">
                      <label className="label sm:pt-2" htmlFor={`${uid}-v-${i}`}>{labelOf(r.path)}</label>
                      <div>
                        <input id={`${uid}-v-${i}`} className="field" value={r.value} maxLength={100} autoComplete="off"
                          aria-invalid={issues[i] ? true : undefined} aria-describedby={issues[i] ? `${uid}-e-${i}` : undefined}
                          onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
                        {issues[i] && <p id={`${uid}-e-${i}`} className="mt-1 text-[13px] text-signal">{issues[i]}</p>}
                      </div>
                      <Button type="button" variant="ghost" size="sm" aria-label={`Remove the default for ${labelOf(r.path)}`}
                        onClick={() => setRows(rows.filter((_, j) => j !== i))}><Trash2 className="size-4" aria-hidden /></Button>
                    </li>
                  ))}
                </ul>
              )}
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-0 flex-1 sm:max-w-sm">
                <label className="label" htmlFor={`${uid}-add`}>Add a default for</label>
                <select id={`${uid}-add`} className="field" value={addPath} onChange={(e) => setAddPath(e.target.value)} disabled={free.length === 0}>
                  <option value="">Choose a token</option>
                  {GROUPS.map((g) => {
                    const items = free.filter((t) => t.group === g);
                    return items.length ? <optgroup key={g} label={g}>{items.map((t) => <option key={t.path} value={t.path}>{t.label}</option>)}</optgroup> : null;
                  })}
                </select>
              </div>
              <Button type="button" size="sm" disabled={!addPath} onClick={() => { setRows([...rows, { path: addPath, value: '' }]); setAddPath(''); }}>Add</Button>
            </div>
            <div><Button type="button" variant="secondary" disabled={pending} onClick={save}>{pending ? 'Saving…' : 'Save defaults'}</Button></div>
            {say && (say.tone === 'error'
              ? <p role="alert" className="rounded bg-signal-wash px-3 py-2 text-[13px] text-signal">{say.text}</p>
              : <p role="status" aria-live="polite" className="text-[13px] text-ink-soft">{say.text}</p>)}
          </>
        )}
      </Card>
    </section>
  );
}
