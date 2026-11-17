'use client';

import { BookmarkPlus, LayoutTemplate, Send, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { useId, useState, useTransition } from 'react';
import { draftWithAiAction, saveAsTemplateAction, saveSelectionAsSectionAction, sendTestAction } from '@/app/(app)/marketing/emails/[id]/actions';
import { Button } from '@/components/ui';
import type { Block, BlockDocument } from '@/marketing/types';

type Tool = 'template' | 'section' | 'test' | 'ai';
type Say = { tone: 'ok' | 'error'; text: React.ReactNode } | null;

export interface ToolsProps {
  emailId: string; emailName: string; designed: boolean; canEdit: boolean;
  aiAvailable: boolean; seedCount: number; myEmail: string; savedVersion: number; changedSince: boolean;
  /** The selected block and the blocks inside its columns, or null when nothing is selected. */
  selection: { root: string[]; blocks: Record<string, Block> } | null;
  onDraft: (d: { document: BlockDocument; subject: string }) => void;
}

const REASONS: Record<string, string> = {
  not_seed_address: 'is not a Practice Ops user or on the seed list',
  suppressed_manual: 'is suppressed',
};
const why = (r: string) => REASONS[r] ?? `was blocked (${r.replace(/_/g, ' ')})`;
const plain = (e: { message: string; hint?: string }) => `${e.message}${e.hint ? ` ${e.hint}` : ''}`;

function Message({ say }: { say: Say }) {
  if (!say) return <p role="status" aria-live="polite" className="sr-only" />;
  return say.tone === 'error'
    ? <p role="alert" className="rounded bg-signal-wash px-3 py-2 text-[13px] text-signal">{say.text}</p>
    : <p role="status" aria-live="polite" className="rounded bg-ink/[0.06] px-3 py-2 text-[13px]">{say.text}</p>;
}

const PANEL = 'grid gap-2 rounded-lg border border-rule bg-surface p-3 shadow-card';

/**
 * The editor bar's tools: save as template, save selection as section, test send and AI draft. One opens at a time below the
 * buttons. Every tool calls a server action that checks the permission again; the buttons only hide what the person cannot use.
 */
export function EditorTools(p: ToolsProps) {
  const [open, setOpen] = useState<Tool | null>(null);
  const [say, setSay] = useState<Say>(null);
  const [pending, start] = useTransition();
  const uid = useId();
  const [tplName, setTplName] = useState(`${p.emailName} template`);
  const [secName, setSecName] = useState('');
  const [to, setTo] = useState<'me' | 'seed'>('me');
  const [brief, setBrief] = useState('');
  const [mode, setMode] = useState<'draft' | 'rewrite' | 'shorten'>('draft');
  const [draft, setDraft] = useState<{ document: BlockDocument; subject: string } | null>(null);

  if (!p.canEdit) return null;
  const toggle = (t: Tool) => { setOpen(open === t ? null : t); setSay(null); setDraft(null); };
  const tab = (t: Tool, label: string, icon: React.ReactNode) => (
    <Button size="sm" aria-expanded={open === t} aria-controls={`${uid}-${t}`} onClick={() => toggle(t)}>{icon}{label}</Button>
  );
  const inside = p.selection ? Object.keys(p.selection.blocks).length - 1 : 0;

  return (
    <div className="grid gap-2">
      <div role="group" aria-label="Email tools" className="flex flex-wrap items-center gap-2">
        {tab('template', 'Save as template', <LayoutTemplate className="size-4" aria-hidden />)}
        {p.designed && tab('section', 'Save selection as section', <BookmarkPlus className="size-4" aria-hidden />)}
        {tab('test', 'Send test', <Send className="size-4" aria-hidden />)}
        {p.designed && p.aiAvailable && tab('ai', 'Draft with AI', <Sparkles className="size-4" aria-hidden />)}
      </div>

      {open === 'template' && (
        <form id={`${uid}-template`} aria-label="Save as template" className={`${PANEL} sm:max-w-md`}
          onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              const r = await saveAsTemplateAction(p.emailId, tplName);
              setSay(r.ok ? { tone: 'ok', text: <>Template saved. <Link className="underline" href="/marketing/templates">Open templates</Link></> } : { tone: 'error', text: plain(r.error) });
            });
          }}>
          <div>
            <label className="label" htmlFor={`${uid}-tn`}>Template name</label>
            <input id={`${uid}-tn`} className="field" value={tplName} onChange={(e) => setTplName(e.target.value)} required maxLength={120} autoComplete="off" />
          </div>
          <p className="text-[13px] text-ink-soft">Copies this email, its blocks, subject and sender. This email stays as it is.</p>
          <div><Button type="submit" variant="primary" size="sm" disabled={pending || !tplName.trim()}>Save template</Button></div>
          <Message say={say} />
        </form>
      )}

      {open === 'section' && (
        <form id={`${uid}-section`} aria-label="Save selection as section" className={`${PANEL} sm:max-w-md`}
          onSubmit={(e) => {
            e.preventDefault();
            if (!p.selection) return;
            start(async () => {
              const r = await saveSelectionAsSectionAction({ name: secName, blocks: p.selection });
              setSay(r.ok ? { tone: 'ok', text: 'Section saved. It appears under Saved sections the next time you open an email.' } : { tone: 'error', text: plain(r.error) });
              if (r.ok) setSecName('');
            });
          }}>
          {p.selection
            ? <p className="text-[13px] text-ink-soft">Saves the selected block{inside > 0 ? ` and the ${inside} inside it` : ''} so you can reuse it in other emails.</p>
            : <p className="text-[13px] text-ink-soft">Select a block on the canvas first. A block with columns is saved with everything inside it.</p>}
          <div>
            <label className="label" htmlFor={`${uid}-sn`}>Section name</label>
            <input id={`${uid}-sn`} className="field" value={secName} onChange={(e) => setSecName(e.target.value)} required maxLength={120} autoComplete="off" disabled={!p.selection} />
          </div>
          <div><Button type="submit" variant="primary" size="sm" disabled={pending || !p.selection || !secName.trim()}>Save section</Button></div>
          <Message say={say} />
        </form>
      )}

      {open === 'test' && (
        <form id={`${uid}-test`} aria-label="Send a test email" className={`${PANEL} sm:max-w-md`}
          onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              const r = await sendTestAction({ emailId: p.emailId, to });
              if (!r.ok) { setSay({ tone: 'error', text: plain(r.error) }); return; }
              const blocked = r.data.blocked;
              setSay(blocked.length
                ? { tone: 'error', text: `${r.data.sent} sent. ${blocked.map((b) => `${b.to} ${why(b.reason)}`).join('; ')}.` }
                : { tone: 'ok', text: `${r.data.sent} test ${r.data.sent === 1 ? 'email' : 'emails'} sent, with [Test] in the subject.` });
            });
          }}>
          <fieldset className="grid gap-1 border-0 p-0">
            <legend className="label">Send the test to</legend>
            <label className="flex min-h-9 items-center gap-2 text-[14px]">
              <input type="radio" name={`${uid}-to`} checked={to === 'me'} onChange={() => setTo('me')} />Me ({p.myEmail})
            </label>
            <label className="flex min-h-9 items-center gap-2 text-[14px]">
              <input type="radio" name={`${uid}-to`} checked={to === 'seed'} disabled={p.seedCount === 0} onChange={() => setTo('seed')} />
              The seed list ({p.seedCount} {p.seedCount === 1 ? 'address' : 'addresses'})
            </label>
            {p.seedCount === 0 && <p className="text-[13px] text-ink-soft">The seed list is empty. Add addresses to it in marketing settings.</p>}
          </fieldset>
          {p.savedVersion < 1
            ? <p className="text-[13px] text-ink-soft">A test sends a saved version. Press Save version first.</p>
            : <p className="text-[13px] text-ink-soft">
              Sends version {p.savedVersion}{p.changedSince ? '. Your changes since then are not in it; press Save version to include them' : ''}. It goes through the same checks as a real send, to Practice Ops users and the seed list only.
            </p>}
          <div><Button type="submit" variant="primary" size="sm" disabled={pending || p.savedVersion < 1}>Send test</Button></div>
          <Message say={say} />
        </form>
      )}

      {open === 'ai' && p.aiAvailable && (
        <form id={`${uid}-ai`} aria-label="Draft with AI" className={`${PANEL} sm:max-w-xl`}
          onSubmit={(e) => {
            e.preventDefault();
            setDraft(null);
            start(async () => {
              const r = await draftWithAiAction({ emailId: p.emailId, brief, mode });
              if (!r.ok) { setSay({ tone: 'error', text: plain(r.error) }); return; }
              setSay(null);
              setDraft(r.data);
            });
          }}>
          <div>
            <label className="label" htmlFor={`${uid}-mode`}>What to do</label>
            <select id={`${uid}-mode`} className="field" value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
              <option value="draft">Write a new email</option><option value="rewrite">Rewrite this email</option><option value="shorten">Shorten this email</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor={`${uid}-brief`}>Brief</label>
            <textarea id={`${uid}-brief`} className="field min-h-20" value={brief} onChange={(e) => setBrief(e.target.value)} maxLength={4000} required aria-describedby={`${uid}-brief-h`} />
            <p id={`${uid}-brief-h`} className="mt-1 text-[13px] text-ink-soft">Say what the email is for and who gets it. The draft is a starting point: nothing is sent or saved until you use it.</p>
          </div>
          <div><Button type="submit" variant="primary" size="sm" disabled={pending || brief.trim().length < 3}>{pending ? 'Drafting…' : 'Write draft'}</Button></div>
          <Message say={say} />
          {draft && (
            <div role="status" className="grid gap-2 rounded bg-ink/[0.06] p-3">
              <p className="text-[14px]"><span className="font-semibold">Subject:</span> {draft.subject || 'None suggested'}</p>
              <p className="text-[13px] text-ink-soft">{draft.document.root.length} blocks. Using it replaces this email&apos;s blocks{draft.subject ? ' and subject' : ''}; saved versions are not changed.</p>
              <div className="flex gap-2">
                <Button type="button" variant="primary" size="sm" onClick={() => { p.onDraft(draft); setDraft(null); setOpen(null); }}>Use this draft</Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(null)}>Discard</Button>
              </div>
            </div>
          )}
        </form>
      )}
    </div>
  );
}
