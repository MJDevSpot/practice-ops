import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { has, OpsError, records } from '@/services';
import type { AutomationGraph, JourneyWindow, PauseRange, TriggerSpec } from '../../automation/types';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '../ui';
import { Builder } from './builder';
import { EnrolPeople } from './enrol-people';
import { NewAutomation } from './new-automation';
import { loadOptions } from './options';
import { listRunsFor } from './ops';
import type { RunRow } from './runs';

type Row = Record<string, unknown>;
const str = (v: unknown) => (v == null ? null : String(v));
const flag = (o: unknown, k: string) => !!o && typeof o === 'object' && (o as Record<string, unknown>)[k] === true;
const ids = (v: unknown, single: unknown): string[] => [...new Set([...(Array.isArray(v) ? v.map(String) : []), ...(single ? [String(single)] : [])])];

/** The list of automations of one kind with status and counts, plus the "new" form for people who may edit. */
export async function AutomationList({ kind, base, title, eyebrow, lead }: { kind: 'Journey' | 'Rule'; base: string; title: string; eyebrow: string; lead: string }) {
  const ctx = await screenCtx();
  if (!has(ctx, 'automation.view')) notFound();
  const list = await records.query(ctx, 'Automation', {
    fields: ['Name', 'Status', 'SubjectType', 'Active', 'Completed', 'Exited'], where: [{ field: 'Kind', value: kind }],
    orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200,
  });
  return (
    <>
      <PageHeader eyebrow={eyebrow} title={title} lead={lead} />
      {has(ctx, 'automation.edit') && <NewAutomation kind={kind} base={base} />}
      <Card className="overflow-x-auto">
        {list.records.length === 0 ? <EmptyState title={`No ${kind === 'Journey' ? 'journeys' : 'rules'} yet`}>Create one, build the flow, then activate it.</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">Name</th>{kind === 'Rule' && <th className="th">Runs on</th>}<th className="th">Status</th><th className="th text-right">In it now</th><th className="th text-right">Completed</th><th className="th text-right">Left early</th></tr></thead>
            <tbody>
              {list.records.map((a) => (
                <tr key={String(a.Id)} className="row">
                  <td className="td"><RecordLink href={`${base}/${String(a.Id)}`}>{String(a.Name)}</RecordLink></td>
                  {kind === 'Rule' && <td className="td">{String(a.SubjectType)}</td>}
                  <td className="td"><StatusBadge status={a.Status as string} /></td>
                  <td className="td num text-right">{Number(a.Active ?? 0)}</td>
                  <td className="td num text-right">{Number(a.Completed ?? 0)}</td>
                  <td className="td num text-right">{Number(a.Exited ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

/** One automation's builder page: loads the automation, its versions, the pickers and the latest runs as the signed-in user. */
export async function AutomationEditor({ id, kind, base, listLabel, eyebrow }: { id: string; kind: 'Journey' | 'Rule'; base: string; listLabel: string; eyebrow?: string }) {
  const ctx = await screenCtx();
  if (!has(ctx, 'automation.view')) notFound();
  let a: Row;
  try { a = await records.get(ctx, 'Automation', id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  if (a.Kind !== kind) notFound();
  const [versions, opts, runRecords] = await Promise.all([
    records.query(ctx, 'AutomationVersion', { fields: ['VersionNumber', 'Note', 'Graph', 'CreatedDate'], where: [{ field: 'AutomationId', value: id }], orderBy: [{ field: 'VersionNumber', dir: 'desc' }], limit: 100 }),
    loadOptions(ctx),
    listRunsFor(ctx, id),
  ]);
  const current = Number(a.CurrentVersion);
  const graph = (versions.records.find((v) => Number(v.VersionNumber) === current)?.Graph ?? { start: '', steps: {} }) as AutomationGraph;
  const runs: RunRow[] = runRecords.map((r) => ({
    id: String(r.Id), subject: String(r.SubjectId), subjectType: String(r.SubjectType), status: String(r.Status), step: str(r.CurrentStepId),
    enteredAt: str(r.EnteredAt), exitedAt: str(r.ExitedAt), reason: str(r.ExitReason), error: str(r.LastError),
  }));
  return (
    <>
      <PageHeader eyebrow={<Link href={base} className="underline underline-offset-4">{eyebrow ?? listLabel}</Link>} title={String(a.Name)} lead={`${String(a.SubjectType)} ${kind === 'Journey' ? 'journey' : 'rule'}`} />
      {kind === 'Journey' && a.SubjectType === 'Contact' && (
        <EnrolPeople id={id} status={String(a.Status)} canEnrol={has(ctx, 'automation.activate')} lists={opts.lists} segments={opts.segments} />
      )}
      <Builder
        id={id} kind={kind} subjectType={a.SubjectType as 'Contact' | 'Deal' | 'Account'} status={String(a.Status)} version={current} graph={graph}
        triggers={(a.Triggers as TriggerSpec[]) ?? []} entryPolicy={a.EntryPolicy === 'ReEnter' ? 'ReEnter' : 'Once'} reEntryTriggerIds={(a.ReEntryTriggerIds as string[]) ?? []}
        suppressionListId={str(a.SuppressionListId)} suppressionSegmentId={str(a.SuppressionSegmentId)} goal={(a.Goal as Record<string, unknown>) ?? null}
        exits={{ reply: flag(a.Exits, 'reply'), meeting: flag(a.Exits, 'meeting'), dealCreated: flag(a.Exits, 'dealCreated'), companyWide: flag(a.Exits, 'companyWide') }}
        onReply={['email', 'text'].includes(String((a.ExitRules as { onReply?: unknown } | null)?.onReply)) ? (a.ExitRules as { onReply: 'email' | 'text' }).onReply : 'any'}
        replyMatch={a.ReplyMatch === 'Thread' ? 'Thread' : 'AnyInbound'}
        window={(a.Window as JourneyWindow | null) ?? null} pauseDates={(a.PauseDates as PauseRange[] | null) ?? []} leaveWhenNoLongerMatching={a.LeaveWhenNoLongerMatching === true}
        suppressionListIds={ids(a.SuppressionListIds, a.SuppressionListId)} suppressionSegmentIds={ids(a.SuppressionSegmentIds, a.SuppressionSegmentId)} campaignId={str(a.CampaignId)}
        canEdit={has(ctx, 'automation.edit')} canActivate={has(ctx, 'automation.activate')} opts={opts} runs={runs}
        versions={versions.records.map((v) => ({ number: Number(v.VersionNumber), note: str(v.Note), at: str(v.CreatedDate), steps: Object.keys((v.Graph as AutomationGraph | null)?.steps ?? {}).length, current: Number(v.VersionNumber) === current }))}
      />
    </>
  );
}
