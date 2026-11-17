'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';
import { addAudienceAction, audiencesAction } from './actions';

interface Opt { id: string; name: string }

/** Adds everyone now in one list or one segment (at most 2,000 in one go). Sends nothing and gives no consent. */
export function AddAudience({ campaignId, onAdded }: { campaignId: string; onAdded: () => Promise<void> | void }) {
  const act = useAct();
  const [open, setOpen] = useState(false);
  const [opts, setOpts] = useState<{ lists: Opt[]; segments: Opt[] } | null>(null);
  const [choice, setChoice] = useState('');
  const [pending, start] = useTransition();

  const show = () => start(async () => {
    setOpen(true);
    if (!opts) setOpts(((await act(audiencesAction())) as { lists: Opt[]; segments: Opt[] } | null) ?? { lists: [], segments: [] });
  });
  const add = () => start(async () => {
    const [kind, id] = choice.split(':');
    if (!id) return;
    const r = await act(addAudienceAction(campaignId, kind === 'list' ? { listId: id } : { segmentId: id }), (d) => {
      const { added, already } = d as { added: number; already: number };
      return { title: `${added.toLocaleString('en-US')} ${added === 1 ? 'person' : 'people'} added`, body: already ? `${already.toLocaleString('en-US')} already in the campaign were left as they were.` : undefined };
    });
    if (!r) return;
    setChoice('');
    setOpen(false);
    await onAdded();
  });

  if (!open) return <div className="mt-3"><Button size="sm" onClick={show} disabled={pending} aria-expanded={false}>Add from a list or segment</Button></div>;
  const none = opts !== null && opts.lists.length === 0 && opts.segments.length === 0;
  return (
    <form className="mt-3 flex flex-wrap items-end gap-2" aria-label="Add from a list or segment" onSubmit={(e) => { e.preventDefault(); add(); }}>
      {opts === null ? <p className="text-[14px] text-ink-soft" role="status">Loading lists and segments…</p> : none ? (
        <p className="text-[14px] text-ink-soft" role="status">There are no lists or segments yet. Build one under Audiences.</p>
      ) : (
        <>
          <div className="min-w-[220px] flex-1">
            <label className="label" htmlFor="cm-audience">Add everyone now in</label>
            <select id="cm-audience" className="field" value={choice} onChange={(e) => setChoice(e.target.value)}>
              <option value="">Choose a list or segment…</option>
              {opts.lists.length > 0 && <optgroup label="Lists">{opts.lists.map((o) => <option key={o.id} value={`list:${o.id}`}>{o.name}</option>)}</optgroup>}
              {opts.segments.length > 0 && <optgroup label="Segments">{opts.segments.map((o) => <option key={o.id} value={`segment:${o.id}`}>{o.name}</option>)}</optgroup>}
            </select>
          </div>
          <Button type="submit" variant="primary" disabled={pending || !choice}>{pending ? 'Adding…' : 'Add them'}</Button>
        </>
      )}
      <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      <p className="w-full text-[13px] text-ink-soft">Up to 2,000 people in one go; a bigger list or segment is refused, not cut short. Nobody is sent anything.</p>
    </form>
  );
}
