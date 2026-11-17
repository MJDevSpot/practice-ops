'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { saveExclusionsAction } from '../actions';

interface Opt { id: string; name: string }

/**
 * Draft only: the lists and segments to leave out. A deleted segment still chosen is shown so it can be taken out;
 * scheduling is refused until it is.
 */
export function Exclusions({ id, lists, segments, initial, missingSegments, canEdit }: {
  id: string; lists: Opt[]; segments: Opt[]; initial: { listIds: string[]; segmentIds: string[] }; missingSegments: string[]; canEdit: boolean;
}) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [listIds, setListIds] = useState(initial.listIds);
  const [segmentIds, setSegmentIds] = useState(initial.segmentIds);
  const segOpts = [...segments, ...missingSegments.map((s) => ({ id: s, name: 'Deleted segment (take it out)' }))];

  return (
    <Card className="mb-4 p-4">
      <h2 className="mb-1 text-[18px] text-ink">Who to leave out</h2>
      <p className="mb-3 text-[14px] text-ink-soft">
        Members of these lists are left out first, then whoever is in these segments when the broadcast is prepared for sending. Review shows how many each removes.
      </p>
      {missingSegments.length > 0 && (
        <p role="alert" className="mb-3 text-[14px] font-semibold text-signal">
          {missingSegments.length === 1 ? 'A segment to leave out has been deleted.' : `${missingSegments.length} segments to leave out have been deleted.`} Take it out before scheduling.
        </p>
      )}
      <form className="grid gap-3 md:grid-cols-2" onSubmit={(e) => {
        e.preventDefault();
        start(async () => { if (await act(saveExclusionsAction(id, { excludeListIds: listIds, excludeSegmentIds: segmentIds }), 'Saved who to leave out') !== null) router.refresh(); });
      }}>
        <fieldset disabled={!canEdit || pending} className="contents">
          <div>
            <label className="label" htmlFor="ex-lists">Lists to leave out</label>
            <select id="ex-lists" multiple className="field h-28 py-1" value={listIds} onChange={(e) => setListIds([...e.target.selectedOptions].map((o) => o.value))}>
              {lists.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="ex-segments">Segments to leave out</label>
            <select id="ex-segments" multiple className="field h-28 py-1" value={segmentIds} onChange={(e) => setSegmentIds([...e.target.selectedOptions].map((o) => o.value))}>
              {segOpts.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </div>
          <div className="md:col-span-2">
            <Button type="submit" disabled={!canEdit || pending}>{pending ? 'Saving…' : 'Save who to leave out'}</Button>
            {!canEdit && <span className="ml-2 text-[13px] text-ink-soft">Changing this needs marketing edit access.</span>}
          </div>
        </fieldset>
      </form>
    </Card>
  );
}
