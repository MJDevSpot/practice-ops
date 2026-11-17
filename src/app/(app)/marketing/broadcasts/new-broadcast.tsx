'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { createDraftAction } from './actions';

interface Opt { id: string; name: string }

/** Starts a draft: the email (Ready only), one segment or one list, and lists and segments to leave out. The rest is set on the broadcast page. */
export function NewBroadcast({ emails, textTemplates = [], segments, lists, campaigns = [] }: { emails: Opt[]; textTemplates?: Opt[]; segments: Opt[]; lists: Opt[]; campaigns?: Opt[] }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  const [emailId, setEmailId] = useState('');
  const [medium, setMedium] = useState<'Email' | 'Text'>('Email');
  const [textId, setTextId] = useState('');
  const contentId = medium === 'Text' ? textId : emailId;
  const [kind, setKind] = useState<'segment' | 'list'>('list');
  const [audienceId, setAudienceId] = useState('');
  const [exclude, setExclude] = useState<string[]>([]);
  const [excludeSegs, setExcludeSegs] = useState<string[]>([]);
  const [campaignId, setCampaignId] = useState('');
  const pool = kind === 'segment' ? segments : lists;

  return (
    <Card className="mb-6 p-4">
      <h2 className="mb-3 text-[18px] text-ink">New broadcast</h2>
      <form className="grid gap-3 md:grid-cols-2" onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const r = await act(createDraftAction({ name, ...(medium === 'Text' ? { medium, textTemplateId: textId } : { emailId }), audience: { kind, id: audienceId }, excludeListIds: exclude, excludeSegmentIds: excludeSegs, ...(campaignId ? { campaignId } : {}) }), 'Draft created');
          if (r) router.push(`/marketing/broadcasts/${String((r as { Id: string }).Id)}`);
        });
      }}>
        <div>
          <label className="label" htmlFor="nb-name">Name</label>
          <input id="nb-name" className="field" required value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="nb-medium">Send as</label>
          <select id="nb-medium" className="field" value={medium} onChange={(e) => setMedium(e.target.value as 'Email' | 'Text')}>
            <option value="Email">Email</option><option value="Text">Text message</option>
          </select>
        </div>
        {medium === 'Email' ? (
          <div>
            <label className="label" htmlFor="nb-email">Email (Ready only)</label>
            <select id="nb-email" className="field" required value={emailId} onChange={(e) => setEmailId(e.target.value)}>
              <option value="">Choose an email</option>
              {emails.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            {emails.length === 0 && <p className="mt-1 text-[13px] text-ink-soft">No email is Ready yet. Finish an email and pass its checks first.</p>}
          </div>
        ) : (
          <div>
            <label className="label" htmlFor="nb-text">Text template (Ready only)</label>
            <select id="nb-text" className="field" required value={textId} onChange={(e) => setTextId(e.target.value)}>
              <option value="">Choose a text template</option>
              {textTemplates.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
            {textTemplates.length === 0 && <p className="mt-1 text-[13px] text-ink-soft">No text template is Ready yet. Write one under Text templates and mark it ready.</p>}
          </div>
        )}
        <div>
          <label className="label" htmlFor="nb-kind">Send to</label>
          <div className="flex gap-2">
            <select id="nb-kind" className="field w-32" value={kind} onChange={(e) => { setKind(e.target.value as 'segment' | 'list'); setAudienceId(''); setExclude([]); setExcludeSegs([]); }}>
              <option value="list">A list</option>
              <option value="segment">A segment</option>
            </select>
            <select aria-label="Audience" className="field" required value={audienceId} onChange={(e) => { setAudienceId(e.target.value); setExclude((x) => x.filter((v) => v !== e.target.value)); setExcludeSegs((x) => x.filter((v) => v !== e.target.value)); }}>
              <option value="">Choose one</option>
              {pool.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </div>
        </div>
        <div>
          <label className="label" htmlFor="nb-exclude">Leave out these lists (optional)</label>
          <select id="nb-exclude" multiple className="field h-24 py-1" value={exclude} onChange={(e) => setExclude([...e.target.selectedOptions].map((o) => o.value))}>
            {lists.filter((l) => !(kind === 'list' && l.id === audienceId)).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </div>
        <div>
          <label className="label" htmlFor="nb-exclude-seg">Leave out people in these segments (optional)</label>
          <select id="nb-exclude-seg" multiple aria-describedby="nb-exclude-seg-help" className="field h-24 py-1" value={excludeSegs} onChange={(e) => setExcludeSegs([...e.target.selectedOptions].map((o) => o.value))}>
            {segments.filter((s) => !(kind === 'segment' && s.id === audienceId)).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          <p id="nb-exclude-seg-help" className="mt-1 text-[13px] text-ink-soft">Whoever is in the segment when the broadcast is prepared for sending is left out.</p>
        </div>
        <div>
          <label className="label" htmlFor="nb-campaign">Campaign (optional)</label>
          <select id="nb-campaign" className="field" value={campaignId} onChange={(e) => setCampaignId(e.target.value)}>
            <option value="">No campaign</option>
            {campaigns.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          <p className="mt-1 text-[13px] text-ink-soft">People who are sent this broadcast join the campaign.</p>
        </div>
        <div className="md:col-span-2">
          <Button type="submit" variant="primary" disabled={pending || !name.trim() || !contentId || !audienceId}>{pending ? 'Creating…' : 'Create draft'}</Button>
        </div>
      </form>
    </Card>
  );
}
