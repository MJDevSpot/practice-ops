import { BigNumber, Chart } from './charts';
import type { Col } from './format';
import { ResultTable } from './result-table';

export interface Result1 { columns: Col[]; rows: unknown[][]; hidden: string[]; truncated: boolean }
export const VIS = ['Table', 'Bar', 'Line', 'Number', 'Funnel'] as const;
export type Vis = (typeof VIS)[number];

/** A report result in the chosen visualization. Charts are plain SVG; a hidden-field note never names a value. */
export function Viz({ vis, result }: { vis: Vis; result: Result1 }) {
  return (
    <div>
      {result.hidden.length > 0 && (
        <p className="mb-2 text-[13px] text-ink-soft" role="status">{result.hidden.length === 1 ? 'One field' : `${result.hidden.length} fields`} you cannot see {result.hidden.length === 1 ? 'was' : 'were'} left out.</p>
      )}
      {vis === 'Table' && <ResultTable columns={result.columns} rows={result.rows} truncated={result.truncated} />}
      {(vis === 'Bar' || vis === 'Funnel') && <Chart kind="Bar" columns={result.columns} rows={result.rows} />}
      {vis === 'Line' && <Chart kind="Line" columns={result.columns} rows={result.rows} />}
      {vis === 'Number' && <BigNumber columns={result.columns} rows={result.rows} />}
    </div>
  );
}
