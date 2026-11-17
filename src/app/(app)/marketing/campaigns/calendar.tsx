import Link from 'next/link';
import { Card, cx } from '@/components/ui';

type Item = Record<string, unknown>;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const KIND: Record<string, string> = { Broadcast: 'Broadcast: ', Journey: 'Journey starts: ', Form: 'Form live: ' };
const hrefOf = (it: Item) => (it.Type === 'Journey' ? `/marketing/journeys/${String(it.Id)}` : it.Type === 'Form' ? `/marketing/forms/${String(it.Id)}` : `/marketing/broadcasts/${String(it.Id)}`);

/** A month grid of what is planned (from campaignCalendar). Broadcasts, journeys (activated) and forms (gone live) sit on their day; running sequences are listed under the grid. */
export function MonthCalendar({ month, items, basePath, extraQuery = '' }: { month: string; items: Item[]; basePath: string; extraQuery?: string }) {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const first = new Date(Date.UTC(y, m - 1, 1));
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lead = first.getUTCDay();
  const shift = (d: number) => { const t = new Date(Date.UTC(y, m - 1 + d, 1)); return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`; };
  const href = (mo: string) => `${basePath}?month=${mo}${extraQuery}`;
  const inMonth = (it: Item) => String(it.At ?? '').slice(0, 7) === month;
  const byDay = new Map<number, Item[]>();
  for (const it of items.filter((i) => i.Type !== 'Sequence' && inMonth(i))) {
    const d = Number(String(it.At).slice(8, 10));
    byDay.set(d, [...(byDay.get(d) ?? []), it]);
  }
  const running = items.filter((i) => i.Type === 'Sequence');
  const cells = [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)];
  const title = first.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return (
    <Card className="p-4">
      <div className="mb-3 flex items-center justify-between">
        <Link className="font-semibold text-ink underline decoration-rule underline-offset-4" href={href(shift(-1))}>Previous</Link>
        <h2 className="text-[19px] text-ink">{title}</h2>
        <Link className="font-semibold text-ink underline decoration-rule underline-offset-4" href={href(shift(1))}>Next</Link>
      </div>
      <div className="overflow-x-auto">
        <div className="grid min-w-[640px] grid-cols-7 gap-px rounded-md bg-rule" role="grid" aria-label={`Planned in ${title}`}>
          {DAYS.map((d) => <div key={d} className="bg-cloud-deep px-2 py-1 text-[12px] font-semibold uppercase tracking-wider text-ink-soft" role="columnheader">{d}</div>)}
          {cells.map((d, i) => (
            <div key={i} role="gridcell" className={cx('min-h-[84px] bg-surface p-1.5', d === null && 'bg-cloud-deep/40')}>
              {d !== null && <div className="num text-[12px] text-ink-soft">{d}</div>}
              {d !== null && (byDay.get(d) ?? []).map((it) => (
                <Link key={`${String(it.Type)}${String(it.Id)}`} href={hrefOf(it)} className={cx('mt-1 block truncate rounded px-1.5 py-0.5 text-[12px] font-semibold text-ink', it.Type === 'Broadcast' ? 'bg-sky-wash' : 'border border-rule bg-surface')}
                  title={`${KIND[String(it.Type)] ?? ''}${String(it.Name)} (${String(it.Status)})`}>
                  <span className="sr-only">{KIND[String(it.Type)] ?? ''}</span>{it.Type === 'Broadcast' ? '' : <span aria-hidden="true">{KIND[String(it.Type)]}</span>}{String(it.Name)}
                </Link>
              ))}
            </div>
          ))}
        </div>
      </div>
      {items.every((i) => i.Type === 'Sequence' || !inMonth(i)) && <p className="mt-3 text-[14px] text-ink-soft">No broadcasts, journey starts or forms going live this month.</p>}
      {running.length > 0 && (
        <div className="mt-4">
          <h3 className="text-[15px] font-semibold text-ink">Sequences running</h3>
          <ul className="mt-1 space-y-1 text-[14px]">
            {running.map((s) => <li key={String(s.Id)}><Link className="font-semibold text-ink underline decoration-rule underline-offset-4" href={`/marketing/sequences/${String(s.Id)}`}>{String(s.Name)}</Link>{s.CampaignName ? <span className="text-ink-soft"> in {String(s.CampaignName)}</span> : null}</li>)}
          </ul>
        </div>
      )}
    </Card>
  );
}
