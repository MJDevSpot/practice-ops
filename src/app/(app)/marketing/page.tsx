import { AlertTriangle } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, PageHeader } from '@/components/ui';
import { has, records, type Ctx } from '@/services';

export const metadata = { title: 'Marketing' };

/** A count that stops at 500 (the most one query returns) and says so. */
async function count(ctx: Ctx, object: string, where: { field: string; op?: 'eq' | 'ne' | 'isNull' | 'notNull'; value?: unknown }[] = []): Promise<string> {
  try {
    const r = await records.query(ctx, object, { fields: ['Name'], where, limit: 500 });
    return r.nextCursor ? '500+' : String(r.records.length);
  } catch {
    return '—';
  }
}

export default async function Marketing() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const [emails, templates, lists, segments, broadcasts, sequences, campaigns, sent, domains, forms, journeys, links] = await Promise.all([
    count(ctx, 'Email', [{ field: 'IsTemplate', value: false }]),
    count(ctx, 'Email', [{ field: 'IsTemplate', value: true }]),
    count(ctx, 'List'), count(ctx, 'Segment'),
    count(ctx, 'Broadcast'), count(ctx, 'Sequence'), count(ctx, 'Campaign'),
    count(ctx, 'Broadcast', [{ field: 'Status', value: 'Sent' }]),
    records.query(ctx, 'SendingDomain', { fields: ['Name'], where: [{ field: 'Purpose', value: 'Sending' }, { field: 'Status', value: 'Verified' }], limit: 1 }).then((r) => r.records.length, () => 0),
    count(ctx, 'Form'), count(ctx, 'Automation', [{ field: 'Kind', value: 'Journey' }]), count(ctx, 'TrackedLink'),
  ]);
  const cards = [
    { href: '/marketing/emails', title: 'Emails', n: emails, note: 'Drafts and ready emails' },
    { href: '/marketing/templates', title: 'Templates', n: templates, note: 'Starting points to copy' },
    { href: '/marketing/audiences', title: 'Audiences', n: `${lists} lists, ${segments} segments`, note: 'Lists and rule-based segments' },
    { href: '/marketing/broadcasts', title: 'Broadcasts', n: broadcasts, note: 'One email to one audience' },
    { href: '/marketing/sequences', title: 'Sales sequences', n: sequences, note: 'One-to-one follow-up for sales reps' },
    { href: '/marketing/campaigns', title: 'Campaigns', n: campaigns, note: 'Goals, budget and calendar' },
    { href: '/marketing/reports', title: 'Reports', n: `${sent} sent`, note: 'Results and skipped contacts' },
    { href: '/marketing/forms', title: 'Forms', n: forms, note: 'Sign-up and contact forms for the website' },
    { href: '/marketing/journeys', title: 'Journeys', n: journeys, note: 'Automated steps after a trigger' },
    { href: '/marketing/website', title: 'Website', n: `${links} tracked links`, note: 'Visits, events and tracked links' },
    { href: '/marketing/scoring', title: 'Scoring', n: 'Fit and engagement', note: 'Lead scores and labels' },
    { href: '/marketing/texts', title: 'Texts', n: 'Inbox, templates, consent', note: 'Text messages to people who opted in' },
    { href: '/marketing/ads', title: 'Ads', n: 'Google, Meta, LinkedIn', note: 'Ad accounts, spend, mapping and conversion uploads' },
    { href: '/marketing/attribution', title: 'Attribution', n: 'Campaign revenue', note: 'Spend, leads, deals and revenue by campaign' },
    { href: '/marketing/analytics', title: 'Analytics', n: 'Reports and dashboards', note: 'Build, save and share reports' },
  ];
  const steps = [
    { href: '/marketing/audiences', label: 'Build a segment', note: 'Who should hear from you' },
    { href: '/marketing/emails', label: 'Write an email', note: 'Draft the message' },
    { href: '/marketing/templates', label: 'Save it as a template', note: 'Reuse it next time' },
    { href: '/marketing/journeys', label: 'Build a journey', note: 'A cadence of emails' },
    { href: '/marketing/journeys', label: 'Add people', note: 'Enrol a segment or list' },
    { href: '/marketing/journeys', label: 'Start it', note: 'Activate when ready' },
  ];
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Marketing" lead="Write emails, choose who gets them, send, and see what happened. A journey is a cadence of emails sent over days or weeks." />
      {domains === 0 && (
        <Card className="mb-6 flex items-start gap-3 border-gold p-4" role="status">
          <AlertTriangle className="mt-0.5 size-5 shrink-0 text-ink" aria-hidden />
          <div>
            <h2 className="text-[17px] text-ink">Sending setup</h2>
            <p className="text-[15px] text-ink-soft">No sending domain is verified yet, so nothing can be sent. You can still write emails and build audiences.{' '}
              <Link href="/settings" className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4">Open Settings to verify a domain</Link>.</p>
          </div>
        </Card>
      )}
      <section aria-labelledby="start-here" className="mb-6">
        <h2 id="start-here" className="mb-2 text-[17px] text-ink">Start here</h2>
        <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
          {steps.map((s, i) => (
            <li key={s.label}>
              <Link href={s.href} className="block h-full rounded-xl border border-rule p-3 hover:border-ink/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
                <span className="num text-[13px] font-semibold text-ink-soft">Step {i + 1}</span>
                <span className="block text-[15px] font-semibold text-ink">{s.label}</span>
                <span className="block text-[13px] text-ink-soft">{s.note}</span>
              </Link>
            </li>
          ))}
        </ol>
      </section>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {cards.map((c) => (
          <Link key={c.href} href={c.href} className="group block rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">
            <Card className="h-full p-5 transition-colors group-hover:border-ink/40">
              <h2 className="text-[19px] text-ink">{c.title}</h2>
              <div className="num mt-2 font-display text-[26px] font-extrabold leading-none text-ink">{c.n}</div>
              <p className="mt-2 text-[14px] text-ink-soft">{c.note}</p>
            </Card>
          </Link>
        ))}
      </div>
    </>
  );
}
