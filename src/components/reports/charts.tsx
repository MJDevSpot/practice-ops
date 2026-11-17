import { cellText, plottable, type Col } from './format';

const W = 640;
const H = 220;
const PAD = { l: 56, r: 12, t: 12, b: 44 };
/** Series colours: each is at least 3:1 against white, cloud and both dark chart backgrounds (tests/p8-a11y.test.ts). */
export const SERIES_COLORS = ['#2f78b5', '#a87a10', '#2c8c8c'];
const COLORS = SERIES_COLORS;
const DASH = [undefined, '6 3', '2 3'];

/** Plain-SVG bar or line chart of a result: the first text column labels the points, each numeric column is a series. No dependency. */
export function Chart({ kind, columns, rows }: { kind: 'Bar' | 'Line'; columns: Col[]; rows: unknown[][] }) {
  const p = plottable(columns);
  if (!p || rows.length === 0) return <p className="text-[15px] text-ink-soft">This report has nothing to chart. Show it as a table.</p>;
  const data = rows.slice(0, 60);
  const series = p.values.slice(0, 3);
  const nums = data.flatMap((r) => series.map((i) => Number(r[i] ?? 0)));
  const max = Math.max(1, ...nums);
  const iw = W - PAD.l - PAD.r;
  const ih = H - PAD.t - PAD.b;
  const slot = iw / data.length;
  const y = (v: number) => PAD.t + ih - (v / max) * ih;
  const x = (i: number) => PAD.l + slot * i + slot / 2;
  const first = columns[series[0]!]!;
  const summary = `${kind} chart of ${series.map((i) => columns[i]!.label).join(', ')} by ${columns[p.label]!.label}, ${data.length} points.`;
  return (
    <figure className="m-0">
      <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary} className="h-auto w-full min-w-[480px]">
        {[0, 0.5, 1].map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(max * t)} y2={y(max * t)} stroke="currentColor" strokeOpacity={0.12} />
            <text x={PAD.l - 6} y={y(max * t) + 4} textAnchor="end" fontSize="12" fill="currentColor" fillOpacity={0.7}>{cellText(first, Math.round(max * t * 100) / 100)}</text>
          </g>
        ))}
        {kind === 'Bar' && data.map((r, i) => series.map((s, k) => {
          const bw = Math.max(2, (slot * 0.7) / series.length);
          const v = Number(r[s] ?? 0);
          return <rect key={`${i}-${s}`} x={x(i) - (bw * series.length) / 2 + k * bw} y={y(v)} width={bw - 1} height={PAD.t + ih - y(v)} fill={COLORS[k]} />;
        }))}
        {kind === 'Line' && series.map((s, k) => (
          <polyline key={s} fill="none" stroke={COLORS[k]} strokeWidth={2} strokeDasharray={DASH[k]} points={data.map((r, i) => `${x(i)},${y(Number(r[s] ?? 0))}`).join(' ')} />
        ))}
        {data.map((r, i) => (data.length <= 12 || i % Math.ceil(data.length / 12) === 0) && (
          <text key={i} x={x(i)} y={H - PAD.b + 16} textAnchor="middle" fontSize="12" fill="currentColor" fillOpacity={0.8}>{cellText(columns[p.label]!, r[p.label]).slice(0, 12)}</text>
        ))}
      </svg>
      </div>
      <figcaption className="mt-1 flex flex-wrap gap-3 text-[13px] text-ink-soft">
        {series.map((s, k) => <span key={s}><span aria-hidden style={{ background: COLORS[k] }} className="mr-1 inline-block size-2.5 rounded-sm" />{columns[s]!.label}</span>)}
      </figcaption>
    </figure>
  );
}

/** One big number: the first numeric cell of the first row. */
export function BigNumber({ columns, rows }: { columns: Col[]; rows: unknown[][] }) {
  const found = columns.findIndex((c) => ['Integer', 'Currency', 'Number', 'Duration', 'Quantity'].includes(c.type));
  const i = found < 0 ? 0 : found;
  return (
    <div>
      <div className="num text-[32px] font-semibold text-ink">{cellText(columns[i] ?? { key: '', label: '', type: '' }, rows[0]?.[i])}</div>
      <div className="text-[13px] text-ink-soft">{columns[i]?.label ?? ''}</div>
    </div>
  );
}
