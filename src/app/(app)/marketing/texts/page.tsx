import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, PageHeader, RecordLink } from '@/components/ui';
import { has } from '@/services';

export const metadata = { title: 'Texts' };

/** The text messages home: where to read replies, check consent, and edit templates. */
export default async function TextsPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view') && !has(ctx, 'texts.view')) notFound();
  const cards = [
    ...(has(ctx, 'texts.view') ? [
      { href: '/marketing/texts/inbox', title: 'Inbox', note: 'Texts people sent to Example Co, with replies' },
      { href: '/marketing/texts/consent', title: 'Consent', note: 'Who agreed to texts, who opted out, and numbers on hold' },
    ] : []),
    { href: '/marketing/texts/templates', title: 'Templates', note: 'Approved wording for marketing texts' },
  ];
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Texts" lead="Read and answer texts, and check who may be texted." />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {cards.map((c) => (
          <Card key={c.href} className="p-5">
            <h2 className="text-[19px]"><RecordLink href={c.href}>{c.title}</RecordLink></h2>
            <p className="mt-1 text-[15px] text-ink-soft">{c.note}</p>
          </Card>
        ))}
      </div>
    </>
  );
}
