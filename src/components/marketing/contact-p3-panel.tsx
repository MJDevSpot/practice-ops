import type { ReactNode } from 'react';
import { screenCtx } from '@/auth/session';
import { RelatedList, Section } from '@/components/crm/panels';
import { has, marketing, records } from '@/services';

type Row = Record<string, unknown>;

const when = (v: unknown) => (v ? `${new Date(String(v)).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '');

/** Contact score badge (default model), the last 10 score changes and the last 20 website events on the contact page. */
export async function ContactP3Panel({ id }: { id: string }): Promise<ReactNode> {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) return null;
  const [models, scores, activity] = await Promise.all([
    records.query(ctx, 'ScoringModel', { where: [{ field: 'IsDefault', value: true }], limit: 1 }).then((r) => r.records).catch((): Row[] => []),
    records.query(ctx, 'ContactScore', { where: [{ field: 'ContactId', value: id }], limit: 50 }).then((r) => r.records).catch((): Row[] => []),
    marketing.identity.webActivity(ctx, id, { limit: 20 }).catch((): Row[] => []),
  ]);
  const model = models[0];
  const score = model ? scores.find((s) => s.ModelId === model.Id) : undefined;
  const history = model ? await marketing.scoring.scoreHistory(ctx, { contactId: id, modelId: String(model.Id), limit: 10 }).catch((): Row[] => []) : [];
  if (!score && history.length === 0 && activity.length === 0) return null;
  return (
    <>
      <Section title="Lead score">
        <div className="rounded-xl border border-rule bg-surface p-4 shadow-card">
          <p className="flex flex-wrap items-center gap-2 text-[15px]">
            {score?.Label ? <span className="rounded-full bg-navy px-2.5 py-0.5 text-[13px] font-semibold text-white">{String(score.Label)}</span> : <span className="text-ink-soft">No label</span>}
            <span className="num">Fit {String(score?.Fit ?? 0)}</span><span className="num">Engagement {String(score?.Engagement ?? 0)}</span>
          </p>
          {model && <p className="mt-1 text-[13px] text-ink-soft">{String(model.Name)}</p>}
        </div>
        <RelatedList empty="No score changes yet.">
          {history.map((h) => (
            <li key={String(h.Id)} className="flex items-center justify-between gap-3 px-5 py-2 text-[14px]">
              <span className="min-w-0 truncate">{String(h.Kind)} {String(h.Dimension).toLowerCase()}{h.Reason ? `: ${String(h.Reason)}` : ''}</span>
              <span className="num whitespace-nowrap text-ink-soft">{Number(h.Points) > 0 ? '+' : ''}{String(h.Points)} · {when(h.OccurredAt).slice(0, 10)}</span>
            </li>
          ))}
        </RelatedList>
      </Section>
      <Section title="Website activity">
        <RelatedList empty="No website activity yet.">
          {activity.map((a) => (
            <li key={String(a.Id)} className="px-5 py-2 text-[14px]">
              <div className="truncate">{String(a.Type)}{a.Name && a.Name !== a.Type ? ` · ${String(a.Name)}` : ''} {a.Path ? <span className="text-ink-soft">{String(a.Path)}</span> : null}</div>
              <div className="num text-[13px] text-ink-soft">{when(a.OccurredAt)}</div>
            </li>
          ))}
        </RelatedList>
      </Section>
    </>
  );
}
