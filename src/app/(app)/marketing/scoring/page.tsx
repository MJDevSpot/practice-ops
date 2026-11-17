import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { has } from '@/services';
import { ModelForm, ResetForm, RuleForm } from './editor';
import { listModelsOp } from './ops';
import { formatScoreRule } from './rule-text';

export const metadata = { title: 'Lead scoring' };

const show = (v: unknown) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Scoring models, their rules and thresholds, and a reset for one contact. */
export default async function ScoringPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const canEdit = has(ctx, 'marketing.edit');
  const canConfigure = has(ctx, 'marketing.configure');
  const models = await listModelsOp(ctx);
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Lead scoring" lead="Fit is who a contact is. Engagement is what they do. Thresholds turn the two into a label such as Hot." />

      {canConfigure && (
        <section aria-labelledby="new-model-h" className="mb-8">
          <h2 id="new-model-h" className="mb-3 text-[22px] text-ink">New model</h2>
          <Card className="p-4"><ModelForm /></Card>
        </section>
      )}

      {models.length === 0 && <EmptyState title="No scoring models yet">A default model is created when tracking is set up.</EmptyState>}
      {models.map((m) => (
        <section key={String(m.Id)} aria-labelledby={`m-${String(m.Id)}`} className="mb-10">
          <h2 id={`m-${String(m.Id)}`} className="mb-1 text-[22px] text-ink">{String(m.Name)}{m.IsDefault ? ' (default)' : ''}</h2>
          <p className="mb-3 text-[15px] text-ink-soft">
            {m.ServiceLine ? `Service line: ${String(m.ServiceLine)}. ` : 'Applies to every contact. '}Fit cap {String(m.FitCap)}, engagement cap {String(m.EngagementCap)}. {String(m.Status)}.
          </p>
          <Card className="mb-4 overflow-x-auto">
            {m.rules.length === 0 ? <EmptyState title="No rules yet">Add a Fit rule or an Engagement rule below.</EmptyState> : (
              <table className="w-full">
                <thead><tr><th className="th">Rule</th><th className="th">Dimension</th><th className="th">Matches</th><th className="th text-right">Points</th><th className="th text-right">Decay days</th><th className="th text-right">Cap per 30 days</th></tr></thead>
                <tbody>
                  {m.rules.map((r) => (
                    <tr key={String(r.Id)} className="row">
                      <td className="td">{String(r.Name)}</td><td className="td">{String(r.Dimension)}</td>
                      <td className="td text-[15px]">{formatScoreRule(r.Rule)}</td>
                      <td className="td num text-right">{String(r.Points)}</td><td className="td num text-right">{show(r.DecayDays) || '0'}</td><td className="td num text-right">{show(r.MaxPointsPer30Days) || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
          {canEdit && <Card className="mb-4 p-4"><h3 className="mb-2 text-[17px] text-ink">Add a rule</h3><RuleForm modelId={String(m.Id)} /></Card>}
          {canConfigure && <Card className="p-4"><h3 className="mb-2 text-[17px] text-ink">Model settings</h3><ModelForm model={m} /></Card>}
        </section>
      ))}

      {canEdit && <ResetForm models={models.map((m) => ({ id: String(m.Id), name: String(m.Name) }))} />}
    </>
  );
}
