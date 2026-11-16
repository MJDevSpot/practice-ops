import { EmptyState, Card } from '@/components/ui';
import { cellText, type Col } from './format';

/** A report result as a table. Cells are text. A hidden column is simply not here; `hidden` only drives a quiet note. */
export function ResultTable({ columns, rows, truncated, footnotes, empty }: {
  columns: Col[]; rows: unknown[][]; truncated?: boolean; footnotes?: string[]; empty?: string;
}) {
  if (rows.length === 0) return <Card><EmptyState title="No rows">{empty ?? 'Nothing matches this report for these dates.'}</EmptyState></Card>;
  const numeric = (c: Col) => ['Integer', 'Currency', 'Number', 'Duration', 'Quantity'].includes(c.type);
  return (
    <Card className="overflow-x-auto">
      <table className="w-full">
        <thead><tr>{columns.map((c) => <th key={c.key} scope="col" className={numeric(c) ? 'th text-right' : 'th'}>{c.label}</th>)}</tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="row">
              {columns.map((c, j) => <td key={c.key} className={numeric(c) ? 'td num text-right' : 'td'}>{cellText(c, r[j])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {truncated && <p className="border-t border-rule-soft p-3 text-[13px] text-ink-soft">More rows exist than are shown. Narrow the dates or add a filter.</p>}
      {footnotes && footnotes.length > 0 && (
        <ul className="list-disc space-y-1 border-t border-rule-soft py-3 pl-8 pr-4 text-[13px] text-ink-soft">{footnotes.map((f) => <li key={f}>{f}</li>)}</ul>
      )}
    </Card>
  );
}
