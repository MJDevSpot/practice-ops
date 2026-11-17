import type { ReactNode } from 'react';
import { screenCtx } from '@/auth/session';
import { dealAttributionFor, MODELS } from '@/app/(app)/marketing/attribution/ops';
import { Section } from '@/components/crm/panels';
import { has, OpsError } from '@/services';
import { bpText } from './format';

const NAMES: Record<string, string> = { FirstTouch: 'First touch', LastTouch: 'Last touch', Linear: 'Linear', PositionBased: 'Position based' };

/**
 * Attribution for a deal on the deal page (package 5.S2): the four models' weights at Created and Won. Shows nothing to
 * people without `reports.view`. When attribution cannot be read it says so in one sentence; it never blocks the deal page. Weights only, no amounts.
 */
export async function DealAttributionPanel({ id }: { id: string }): Promise<ReactNode> {
  const ctx = await screenCtx();
  if (!has(ctx, 'reports.view')) return null;
  const failure: { text?: string } = {};
  const a = await dealAttributionFor(ctx, id).catch((e: unknown) => { failure.text = e instanceof OpsError ? e.message : 'Attribution could not be read right now.'; return null; });
  if (!a) return <Section title="Attribution"><p role="alert" className="text-[15px] text-ink-soft">{failure.text}</p></Section>;
  const moments = (['Created', 'Won'] as const).filter((m) => Object.keys(a[m]).length > 0);
  return (
    <Section title="Attribution">
      {moments.length === 0 ? <p className="text-[15px] text-ink-soft">Not attributed yet. Weights appear when the deal is created and when it is won.</p> : moments.map((m) => (
        <div key={m} className="mb-3">
          <h4 className="mb-1 text-[13px] font-semibold text-ink-soft">At {m === 'Created' ? 'creation' : 'won'}</h4>
          <dl className="space-y-1 text-[15px]">
            {MODELS.filter((k) => a[m][k]).map((k) => (
              <div key={k} className="flex justify-between gap-3">
                <dt className="text-ink-soft">{NAMES[k]}</dt>
                <dd className="text-right text-ink">{a[m][k]!.map((x) => `${x.label} ${bpText(x.weight)}`).join(', ')}</dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </Section>
  );
}
