import { Card } from '@/components/ui';

export interface HealthDay { Day: string; Sent: number; Delivered: number; HardBounced: number; SoftBounced: number; Complained: number; HumanOpened: number; HumanClicked: number }
export interface HealthDomain { Id: string; Name: string; days: HealthDay[] }

const pct = (n: number, d: number) => (d > 0 ? (n / d) * 100 : 0);
const fmtPct = (v: number) => `${v.toFixed(v < 10 ? 2 : 1)}%`;

/** Inline SVG sparkline, no chart library. The numbers sit in the table below, so the line is a summary only. */
function Spark({ values, label }: { values: number[]; label: string }) {
  const w = 120, h = 28;
  const max = Math.max(...values, 0);
  const pts = values.map((v, i) => `${values.length > 1 ? (i / (values.length - 1)) * w : w / 2},${max > 0 ? h - 2 - (v / max) * (h - 4) : h - 2}`).join(' ');
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width={w} height={h} role="img" aria-label={label} className="text-ink">
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** Per sending domain: the last 30 days as a table and four sparklines. Visible with marketing.view. */
export function SenderHealthSection({ domains }: { domains: HealthDomain[] }) {
  return (
    <section>
      <h2 className="text-[19px] text-ink">Sender health</h2>
      <p className="mb-3 text-[15px] text-ink-soft">The last 30 days for each sending domain. Opens and clicks count real people only, not mail scanners.</p>
      {domains.length === 0 && <Card className="p-5 text-ink-soft">No sending domains yet.</Card>}
      <div className="grid gap-4">
        {domains.map((d) => {
          const series: [string, number[], string][] = [
            ['Delivered', d.days.map((x) => x.Delivered), String(d.days.reduce((a, x) => a + x.Delivered, 0).toLocaleString('en-US'))],
            ['Bounce rate', d.days.map((x) => pct(x.HardBounced + x.SoftBounced, x.Sent)), fmtPct(pct(d.days.reduce((a, x) => a + x.HardBounced + x.SoftBounced, 0), d.days.reduce((a, x) => a + x.Sent, 0)))],
            ['Complaint rate', d.days.map((x) => pct(x.Complained, x.Sent)), fmtPct(pct(d.days.reduce((a, x) => a + x.Complained, 0), d.days.reduce((a, x) => a + x.Sent, 0)))],
            ['Human engagement', d.days.map((x) => pct(x.HumanOpened + x.HumanClicked, x.Delivered)), fmtPct(pct(d.days.reduce((a, x) => a + x.HumanOpened + x.HumanClicked, 0), d.days.reduce((a, x) => a + x.Delivered, 0)))],
          ];
          return (
            <Card key={d.Id} className="overflow-hidden">
              <div className="border-b border-rule px-5 py-3"><h3 className="text-[17px] font-semibold">{d.Name}</h3></div>
              {d.days.length === 0 ? <p className="px-5 py-4 text-ink-soft">No sends in the last 30 days.</p> : (
                <>
                  <div className="grid gap-4 px-5 py-3 sm:grid-cols-4">
                    {series.map(([label, vals, total]) => (
                      <div key={label}><div className="text-[13px] text-ink-soft">{label}</div><div className="num text-[18px] font-semibold">{total}</div><Spark values={vals} label={`${label}, last 30 days, ${d.Name}`} /></div>
                    ))}
                  </div>
                  <div className="max-h-80 overflow-auto border-t border-rule">
                    <table className="w-full">
                      <thead><tr><th className="th">Day</th><th className="th text-right">Sent</th><th className="th text-right">Delivered</th><th className="th text-right">Bounce rate</th><th className="th text-right">Complaint rate</th><th className="th text-right">Human opens</th><th className="th text-right">Human clicks</th></tr></thead>
                      <tbody>
                        {d.days.map((x) => (
                          <tr key={x.Day} className="row">
                            <td className="td num">{x.Day}</td><td className="td num text-right">{x.Sent}</td><td className="td num text-right">{x.Delivered}</td>
                            <td className="td num text-right">{fmtPct(pct(x.HardBounced + x.SoftBounced, x.Sent))}</td><td className="td num text-right">{fmtPct(pct(x.Complained, x.Sent))}</td>
                            <td className="td num text-right">{x.HumanOpened}</td><td className="td num text-right">{x.HumanClicked}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </Card>
          );
        })}
      </div>
    </section>
  );
}
