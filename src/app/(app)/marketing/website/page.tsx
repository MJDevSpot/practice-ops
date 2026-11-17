import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader, Stat } from '@/components/ui';
import { has } from '@/services';
import { CopyButton, NewLinkForm } from './link-form';
import { listAssetsOp, listLinksOp, websiteReport } from './ops';

export const metadata = { title: 'Website' };

const n = (v: number) => v.toLocaleString('en-US');

/** Website data: page views, sessions, top pages, sources, identified visitors (bots excluded), and tracked links. */
export default async function WebsitePage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const { from, to } = await searchParams;
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const canEdit = has(ctx, 'marketing.edit');
  const [r, links, assets] = await Promise.all([websiteReport(ctx, { from, to }), listLinksOp(ctx), canEdit ? listAssetsOp(ctx) : []]);
  const max = Math.max(1, ...r.byDay.map((d) => d.views));
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Website" lead="Visits from people who agreed to tracking. Bots are left out." />

      <form className="mb-6 flex flex-wrap items-end gap-3" method="get">
        <div><label className="label" htmlFor="w-from">From</label><input id="w-from" name="from" type="date" className="field" defaultValue={r.from} /></div>
        <div><label className="label" htmlFor="w-to">To</label><input id="w-to" name="to" type="date" className="field" defaultValue={r.to} /></div>
        <button type="submit" className="h-10 rounded-md border border-rule bg-surface px-4 text-[15px] font-semibold text-ink shadow-card">Show</button>
      </form>

      <section aria-label="Totals" className="mb-8 grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Stat label="Page views" value={n(r.pageViews)} />
        <Stat label="Sessions" value={n(r.sessions)} />
        <Stat label="Visitors" value={n(r.visitors)} />
        <Stat label="Identified" value={n(r.identified)} sub="Known contacts" />
        <Stat label="Anonymous" value={n(r.anonymous)} />
      </section>

      {r.byDay.length > 0 && (
        <Card className="mb-8 p-4">
          <h2 className="mb-2 text-[19px] text-ink">Page views by day</h2>
          <ol className="flex h-24 items-end gap-1" aria-label="Page views by day">
            {r.byDay.map((d) => <li key={d.day} className="flex-1 rounded-t bg-navy" style={{ height: `${Math.max(4, Math.round((d.views / max) * 100))}%` }} title={`${d.day}: ${d.views}`}><span className="sr-only">{d.day}: {d.views}</span></li>)}
          </ol>
        </Card>
      )}

      <div className="mb-10 grid gap-6 lg:grid-cols-2">
        <section aria-labelledby="pages-h">
          <h2 id="pages-h" className="mb-3 text-[22px] text-ink">Top pages</h2>
          <Card className="overflow-x-auto">
            {r.topPages.length === 0 ? <EmptyState title="No page views in this range">Turn on tracking in Settings, then add the snippet to your site.</EmptyState> : (
              <table className="w-full"><thead><tr><th className="th">Page</th><th className="th text-right">Views</th></tr></thead>
                <tbody>{r.topPages.map((p) => <tr key={p.path} className="row"><td className="td break-all">{p.path}</td><td className="td num text-right">{n(p.views)}</td></tr>)}</tbody></table>
            )}
          </Card>
        </section>
        <section aria-labelledby="src-h">
          <h2 id="src-h" className="mb-3 text-[22px] text-ink">Sources</h2>
          <Card className="overflow-x-auto">
            {r.sources.length === 0 ? <EmptyState title="No sources yet">Sources come from utm_source, utm_medium and the referring site.</EmptyState> : (
              <table className="w-full"><thead><tr><th className="th">Source</th><th className="th text-right">Views</th></tr></thead>
                <tbody>{r.sources.map((s) => <tr key={s.source} className="row"><td className="td break-all">{s.source}</td><td className="td num text-right">{n(s.views)}</td></tr>)}</tbody></table>
            )}
          </Card>
        </section>
      </div>

      <section aria-labelledby="links-h">
        <h2 id="links-h" className="mb-3 text-[22px] text-ink">Tracked links</h2>
        {canEdit && <NewLinkForm assets={assets} />}
        <Card className="overflow-x-auto">
          {links.length === 0 ? <EmptyState title="No tracked links yet">A tracked link counts clicks and downloads, then sends people on to the page or file.</EmptyState> : (
            <table className="w-full">
              <thead><tr><th className="th">Name</th><th className="th">Kind</th><th className="th">Short URL</th><th className="th text-right">Clicks</th></tr></thead>
              <tbody>
                {links.map((l) => (
                  <tr key={l.Id} className="row">
                    <td className="td">{l.Name}</td>
                    <td className="td">{l.Kind}</td>
                    <td className="td"><span className="break-all">{l.shortUrl}</span> <CopyButton text={l.shortUrl} /></td>
                    <td className="td num text-right">{n(l.Clicks)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </section>
    </>
  );
}
