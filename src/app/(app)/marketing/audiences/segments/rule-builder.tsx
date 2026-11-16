'use client';

import { Plus, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import { previewRulesAction, refreshSegmentAction, saveSegmentAction, snapshotAction } from '../actions';
import {
  blankField, childPath, emptyTree, ENGAGEMENT, fromRule, nextKey, OPS, ownsError, toRule, type RuleField, type UiNode,
} from './rule-logic';

interface Props {
  segment: { id: string; name: string; description: string; refreshMinutes: number; rules: unknown; memberCount: number | null; refreshedAt: string | null } | null;
  fields: RuleField[];
  lists: { id: string; name: string }[];
  canEdit: boolean;
}
type Err = { message: string; hint?: string; path?: string };
type Preview = { count: number; sample: Record<string, unknown>[] };

/** Replaces the node with this key anywhere in the tree. `null` removes it (from a group). */
function edit(tree: UiNode, key: string, fn: (n: UiNode) => UiNode | null): UiNode {
  if (tree.key === key) return fn(tree) ?? tree;
  if (tree.k === 'all' || tree.k === 'any') {
    const items: UiNode[] = [];
    for (const c of tree.items) {
      if (c.key === key) { const r = fn(c); if (r) items.push(r); } else items.push(edit(c, key, fn));
    }
    return { ...tree, items };
  }
  if (tree.k === 'not') return tree.item.key === key ? { ...tree, item: fn(tree.item) ?? tree.item } : { ...tree, item: edit(tree.item, key, fn) };
  return tree;
}

function NodeView(p: { node: UiNode; path: string; tree: UiNode; setTree: (t: UiNode) => void; fields: RuleField[]; lists: Props['lists']; err: Err | null; disabled: boolean; root?: boolean }) {
  const { node, path, tree, setTree, fields, lists, err, disabled } = p;
  const mine = err && ownsError(node, path, err.path) ? err : null;
  const patch = (fn: (n: UiNode) => UiNode | null) => setTree(edit(tree, node.key, fn));
  const field = node.k === 'field' ? fields.find((f) => f.name === node.field) : undefined;
  const remove = !p.root && !disabled && (
    <button type="button" aria-label="Remove this rule" className="rounded p-2 text-ink-soft hover:bg-ink/[0.06]" onClick={() => patch(() => null)}><X className="size-4" /></button>
  );
  const sub = (child: UiNode, cp: string) => <NodeView key={child.key} {...p} node={child} path={cp} root={false} />;

  let body: React.ReactNode;
  if (node.k === 'all' || node.k === 'any') {
    body = (
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[15px] text-ink">Contacts who match</span>
          <select aria-label="Match all or any" className="field w-auto" disabled={disabled} value={node.k} onChange={(e) => patch((n) => ({ ...n, k: e.target.value as 'all' | 'any' }) as UiNode)}>
            <option value="all">all of these</option>
            <option value="any">any of these</option>
          </select>
        </div>
        <div className="mt-3 space-y-2 border-l-2 border-rule pl-4">
          {node.items.map((c, i) => sub(c, childPath(path, node.k as 'all' | 'any', i)))}
          {!disabled && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="ghost" onClick={() => patch((n) => (n.k === 'all' || n.k === 'any' ? { ...n, items: [...n.items, blankField()] } : n))}><Plus className="size-4" aria-hidden /> Condition</Button>
              <Button size="sm" variant="ghost" onClick={() => patch((n) => (n.k === 'all' || n.k === 'any' ? { ...n, items: [...n.items, { key: nextKey(), k: 'all', items: [blankField()] }] } : n))}><Plus className="size-4" aria-hidden /> Group</Button>
              <Button size="sm" variant="ghost" onClick={() => patch((n) => (n.k === 'all' || n.k === 'any' ? { ...n, items: [...n.items, { key: nextKey(), k: 'not', item: blankField() }] } : n))}><Plus className="size-4" aria-hidden /> Not</Button>
              <Button size="sm" variant="ghost" onClick={() => patch((n) => (n.k === 'all' || n.k === 'any' ? { ...n, items: [...n.items, { key: nextKey(), k: 'inList', listId: '' }] } : n))}><Plus className="size-4" aria-hidden /> In a list</Button>
              <Button size="sm" variant="ghost" onClick={() => patch((n) => (n.k === 'all' || n.k === 'any' ? { ...n, items: [...n.items, { key: nextKey(), k: 'engagement', kind: 'opened', days: '30', emailId: '' }] } : n))}><Plus className="size-4" aria-hidden /> Engagement</Button>
            </div>
          )}
        </div>
      </div>
    );
  } else if (node.k === 'not') {
    body = (
      <div>
        <span className="text-[15px] font-semibold text-ink">Not this:</span>
        <div className="mt-2 border-l-2 border-rule pl-4">{sub(node.item, childPath(path, 'not'))}</div>
      </div>
    );
  } else if (node.k === 'inList') {
    body = (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[15px] text-ink">Is in the list</span>
        <select aria-label="List" className="field w-full sm:w-64" disabled={disabled} value={node.listId} onChange={(e) => patch((n) => ({ ...n, listId: e.target.value }) as UiNode)}>
          <option value="">Pick a list…</option>
          {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </div>
    );
  } else if (node.k === 'engagement') {
    body = (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[15px] text-ink">Contact</span>
        <select aria-label="Engagement" className="field w-auto" disabled={disabled} value={node.kind} onChange={(e) => patch((n) => ({ ...n, kind: e.target.value }) as UiNode)}>
          {ENGAGEMENT.map((o) => <option key={o.kind} value={o.kind}>{o.label}</option>)}
        </select>
        <span className="text-[15px] text-ink">in the last</span>
        <input aria-label="Days" inputMode="numeric" className="field w-20" disabled={disabled} value={node.days} onChange={(e) => patch((n) => ({ ...n, days: e.target.value }) as UiNode)} />
        <span className="text-[15px] text-ink">days</span>
        <input aria-label="One email only (optional email Id)" placeholder="Any email (or an email Id)" className="field w-full sm:w-56" disabled={disabled} value={node.emailId} onChange={(e) => patch((n) => ({ ...n, emailId: e.target.value }) as UiNode)} />
      </div>
    );
  } else {
    const noValue = node.op === 'isNull' || node.op === 'notNull';
    body = (
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Field" className="field w-full sm:w-52" disabled={disabled} value={node.field} onChange={(e) => patch((n) => ({ ...n, field: e.target.value, value: '' }) as UiNode)}>
          <option value="">Field…</option>
          {fields.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
        </select>
        <select aria-label="Operator" className="field w-40" disabled={disabled} value={node.op} onChange={(e) => patch((n) => ({ ...n, op: e.target.value }) as UiNode)}>
          {OPS.map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}
        </select>
        {!noValue && (field?.kind === 'Picklist' && field.options && node.op !== 'in' ? (
          <select aria-label="Value" className="field w-full sm:w-48" disabled={disabled} value={node.value} onChange={(e) => patch((n) => ({ ...n, value: e.target.value }) as UiNode)}>
            <option value="">Pick…</option>
            {field.options.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        ) : field?.kind === 'Boolean' && node.op !== 'in' ? (
          <select aria-label="Value" className="field w-32" disabled={disabled} value={node.value} onChange={(e) => patch((n) => ({ ...n, value: e.target.value }) as UiNode)}>
            <option value="">Pick…</option><option value="true">Yes</option><option value="false">No</option>
          </select>
        ) : (
          <input aria-label="Value" placeholder={node.op === 'in' ? 'a, b, c' : 'Value'} className="field min-w-0 flex-1 sm:w-48" disabled={disabled} value={node.value} onChange={(e) => patch((n) => ({ ...n, value: e.target.value }) as UiNode)} />
        ))}
      </div>
    );
  }

  return (
    <div className={cx('rounded-lg border bg-surface p-3', mine ? 'border-signal' : 'border-rule')} data-path={path}>
      <div className="flex items-start justify-between gap-2"><div className="min-w-0 flex-1">{body}</div>{remove}</div>
      {mine && <p role="alert" className="mt-2 text-[14px] font-semibold text-signal">{mine.message}{mine.hint ? ` ${mine.hint}` : ''}</p>}
    </div>
  );
}

/** The visual rule builder with a live preview. The server validates every change and names the node that is wrong. */
export function RuleBuilder({ segment, fields, lists, canEdit }: Props) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [tree, setTree] = useState<UiNode>(() => (segment ? fromRule(segment.rules) : emptyTree()));
  const [name, setName] = useState(segment?.name ?? '');
  const [description, setDescription] = useState(segment?.description ?? '');
  const [minutes, setMinutes] = useState(String(segment?.refreshMinutes ?? 60));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [err, setErr] = useState<Err | null>(null);
  const [snap, setSnap] = useState('');
  const rule = useMemo(() => toRule(tree, fields), [tree, fields]);
  const seq = useRef(0);

  useEffect(() => {
    const mine = ++seq.current;
    const t = setTimeout(async () => {
      const r = await previewRulesAction(rule);
      if (mine !== seq.current) return;
      if (r.ok) { setPreview(r.data); setErr(null); } else { setPreview(null); setErr(r.error); }
    }, 450);
    return () => clearTimeout(t);
  }, [rule]);

  const save = () => start(async () => {
    const r = await saveSegmentAction({ id: segment?.id, name, description, refreshMinutes: Number(minutes) || 60, rules: rule });
    if (!r.ok) { setErr(r.error); return; }
    setErr(null);
    await act(Promise.resolve(r), 'Segment saved');
    const id = (r.data as { Id: string }).Id;
    if (!segment) router.push(`/marketing/audiences/segments/${id}`); else router.refresh();
  });
  const refresh = () => start(async () => {
    const r = await act(refreshSegmentAction(segment!.id), (d) => ({ title: `Refreshed: ${d.total} members`, body: `${d.entered} entered, ${d.exited} left.` }));
    if (r) router.refresh();
  });
  const snapshot = () => start(async () => {
    const r = await act(snapshotAction(segment!.id, snap), 'Snapshot list created');
    if (r) router.push(`/marketing/audiences/lists/${(r as { Id: string }).Id}`);
  });
  // An error with no matching node (a name problem, say) is shown at the top.
  const topError = err && err.path === undefined ? err : null;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="space-y-4">
        <Card className="space-y-3 p-4">
          <div><label className="label" htmlFor="seg-name">Name</label><input id="seg-name" className="field" disabled={!canEdit} value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><label className="label" htmlFor="seg-desc">Description</label><input id="seg-desc" className="field" disabled={!canEdit} value={description} onChange={(e) => setDescription(e.target.value)} /></div>
          <div className="max-w-[200px]"><label className="label" htmlFor="seg-min">Refresh every (minutes)</label><input id="seg-min" inputMode="numeric" className="field" disabled={!canEdit} value={minutes} onChange={(e) => setMinutes(e.target.value)} /></div>
        </Card>
        <NodeView node={tree} path="" tree={tree} setTree={setTree} fields={fields} lists={lists} err={err} disabled={!canEdit} root />
        {topError && <p role="alert" className="text-[14px] font-semibold text-signal">{topError.message}{topError.hint ? ` ${topError.hint}` : ''}</p>}
        {canEdit && <div className="flex gap-2"><Button variant="primary" disabled={pending || !name.trim()} onClick={save}>{segment ? 'Save changes' : 'Save segment'}</Button></div>}
      </div>

      <aside className="space-y-4">
        <Card className="p-4" aria-live="polite">
          <div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">Matches now</div>
          <div className="num mt-1 font-display text-[34px] font-extrabold leading-none text-ink">{preview ? preview.count.toLocaleString() : '—'}</div>
          {err && err.path !== undefined && <p className="mt-2 text-[13px] text-ink-soft">Fix the highlighted rule to see the count.</p>}
          {preview && preview.sample.length > 0 && (
            <ul className="mt-3 space-y-1 text-[14px]">
              {preview.sample.map((s) => <li key={String(s.Id)} className="truncate"><span className="font-semibold text-ink">{String(s.Name ?? '')}</span> <span className="text-ink-soft">{String(s.Email ?? '')}</span></li>)}
            </ul>
          )}
          {preview && preview.count === 0 && <p className="mt-2 text-[14px] text-ink-soft">Nobody matches yet.</p>}
        </Card>
        {segment && (
          <Card className="space-y-3 p-4">
            <div className="text-[14px] text-ink-soft">{segment.memberCount ?? 0} saved members{segment.refreshedAt ? `, refreshed ${segment.refreshedAt.slice(0, 16).replace('T', ' ')} UTC` : ', not refreshed yet'}.</div>
            {canEdit && (
              <>
                <Button size="sm" disabled={pending} onClick={refresh}>Refresh now</Button>
                <div>
                  <label className="label" htmlFor="snap-name">Snapshot to a list</label>
                  <div className="flex gap-2"><input id="snap-name" className="field min-w-0 flex-1" placeholder="New list name" value={snap} onChange={(e) => setSnap(e.target.value)} />
                    <Button size="sm" disabled={pending || !snap.trim()} onClick={snapshot}>Snapshot</Button></div>
                  <p className="mt-1 text-[13px] text-ink-soft">Freezes who is in the segment today into a list that does not change.</p>
                </div>
              </>
            )}
          </Card>
        )}
        <Link href="/marketing/audiences" className="text-[14px] font-semibold text-ink underline decoration-rule underline-offset-4">Back to audiences</Link>
      </aside>
    </div>
  );
}
