import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { crm, has, marketing, records } from '@/services';
import { BookingSettings, type BookingRow, type ConnectionOption, type EmailOption, type PageRow } from './booking-settings';

export const metadata = { title: 'Booking pages' };
export const dynamic = 'force-dynamic';

const zoneOf = (tz: unknown) => { try { new Intl.DateTimeFormat('en-US', { timeZone: String(tz) }); return String(tz); } catch { return 'UTC'; } };

/** Booking pages, their public links and upcoming bookings (booking.manage; booking.manageAll shows everyone's). */
export default async function BookingSettingsPage() {
  const ctx = await screenCtx();
  const all = has(ctx, 'booking.manageAll');
  if (!has(ctx, 'booking.manage') && !all) {
    return <div className="grid gap-6"><PageHeader title="Booking pages" /><EmptyState title="You do not have access to booking pages">Ask an owner for booking access.</EmptyState></div>;
  }
  const zone = zoneOf(ctx.actor.timeZone);
  const [pages, connections, emails, upcoming, base] = await Promise.all([
    records.query(ctx, 'BookingPage', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200 }).then((r) => r.records),
    records.query(ctx, 'MailboxConnection', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 100 }).then((r) => r.records),
    records.query(ctx, 'Email', { where: [{ field: 'Class', value: 'Operational' }], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => r.records),
    records.query(ctx, 'Booking', { where: [{ field: 'StartAt', op: 'gte', value: new Date(ctx.now.getTime() - 3_600_000).toISOString() }], orderBy: [{ field: 'StartAt' }], limit: 200 }).then((r) => r.records),
    marketing.tokens.linksBase(ctx).catch(() => ''),
  ]);
  const mine = (r: Record<string, unknown>, key: string) => all || String(r[key]) === ctx.actor.userId;
  const pageRows = pages.filter((p) => mine(p, 'OwnerId'));
  const names = new Map(pageRows.map((p) => [String(p.Id), String(p.Name)]));
  const contactIds = [...new Set(upcoming.map((b) => b.ContactId).filter((x): x is string => typeof x === 'string'))].slice(0, 100);
  const contacts = contactIds.length
    ? await records.query(ctx, 'Contact', { where: [{ field: 'Id', op: 'in', value: contactIds }], limit: 100 }).then((r) => r.records).catch(() => [])
    : [];
  const who = new Map(contacts.map((c) => [String(c.Id), [c.FirstName, c.LastName].filter(Boolean).join(' ') || String(c.Email ?? 'Unknown')]));
  const when = new Intl.DateTimeFormat('en-US', { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' });

  const connectionRows: ConnectionOption[] = connections.map((c) => ({
    Id: String(c.Id), UserId: String(c.UserId), EmailAddress: String(c.EmailAddress ?? ''), canWriteCalendar: crm.mailbox.canWriteCalendar(c),
  }));
  const bookingRows: BookingRow[] = upcoming.filter((b) => mine(b, 'OwnerId')).map((b) => ({
    Id: String(b.Id), Status: String(b.Status), PageName: names.get(String(b.BookingPageId)) ?? 'Booking page',
    Contact: b.ContactId ? who.get(String(b.ContactId)) ?? 'Unknown contact' : 'Website visitor', Start: when.format(new Date(String(b.StartAt))),
  }));
  return (
    <div className="grid gap-8">
      <PageHeader title="Booking pages" lead="Let people book time on your calendar. Each page has a public link you can share." />
      <Card className="p-0">
        <BookingSettings
          pages={pageRows as unknown as PageRow[]} connections={connectionRows} emails={emails.map((e) => ({ Id: String(e.Id), Name: String(e.Name) })) as EmailOption[]}
          bookings={bookingRows} linksBase={base} viewerId={ctx.actor.userId} manageAll={all} zone={zone}
        />
      </Card>
    </div>
  );
}
