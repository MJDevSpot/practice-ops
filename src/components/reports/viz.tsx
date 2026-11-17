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
      {(vis === 'Bar' || vis === 'Funnel' || vis === 'Line') && (
        <>
          <Chart kind={vis === 'Line' ? 'Line' : 'Bar'} columns={result.columns} rows={result.rows} />
          <details className="mt-3">
            <summary className="cursor-pointer text-[14px] font-semibold text-ink">Show the chart data as a table</summary>
            <div className="mt-2"><ResultTable columns={result.columns} rows={result.rows} truncated={result.truncated} /></div>
          </details>
        </>
      )}
      {vis === 'Number' && <BigNumber columns={result.columns} rows={result.rows} />}
    </div>
  );
}
