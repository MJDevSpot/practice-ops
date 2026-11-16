/** Booking settings operations that take a ctx (so tests can call them directly); actions.ts wraps them for the screen. */
import { signToken } from '../../../../public/tokens';
import { has, marketing, OpsError, records, type Ctx } from '@/services';

type Row = Record<string, unknown>;

/** The form's fields in camelCase; undefined fields are left as they are on an edit. */
export interface BookingPageInput {
  id?: string; name: string; slug: string; mailboxConnectionId: string;
  durationMinutes?: number; bufferMinutes?: number; minNoticeMinutes?: number; maxDaysAhead?: number;
  availability?: { timeZone: string; windows: { day: number; startMinute: number; endMinute: number }[] };
  questions?: { id: string; label: string; required?: boolean }[];
  location?: 'Meet' | 'Phone' | 'Custom'; locationDetail?: string | null; confirmEmailId?: string | null;
  status?: 'Draft' | 'Live' | 'Archived'; serviceLine?: string | null;
}

/** Same purpose string the booking service signs manage links with; the owner's cancel button is the page owner acting for the visitor. */
const MANAGE_PURPOSE = 'p3.book';

/** One service call: saveBookingPage. Permissions (booking.manage, manageAll for other people's pages), the slug and the connection are checked there. */
export async function saveBookingPageOp(ctx: Ctx, i: BookingPageInput): Promise<Row> {
  const map: [keyof BookingPageInput, string][] = [
    ['durationMinutes', 'DurationMinutes'], ['bufferMinutes', 'BufferMinutes'], ['minNoticeMinutes', 'MinNoticeMinutes'], ['maxDaysAhead', 'MaxDaysAhead'],
    ['availability', 'Availability'], ['questions', 'Questions'], ['location', 'Location'], ['locationDetail', 'LocationDetail'],
    ['confirmEmailId', 'ConfirmEmailId'], ['status', 'Status'], ['serviceLine', 'ServiceLine'],
  ];
  const values: Row = {};
  for (const [from, to] of map) if (i[from] !== undefined) values[to] = i[from] === '' ? null : i[from];
  return marketing.booking.saveBookingPage(ctx, {
    ...values, ...(i.id && { Id: i.id }), name: i.name, slug: i.slug, mailboxConnectionId: i.mailboxConnectionId,
  });
}

/**
 * Cancels a booking for its page owner (or anyone with booking.manageAll) through the service the visitor's manage link uses,
 * so the calendar event is deleted the same way. Refuses everyone else without revealing the booking.
 */
export async function cancelBookingOp(ctx: Ctx, id: string): Promise<{ cancelled: boolean }> {
  if (!has(ctx, 'booking.manage')) throw new OpsError('PERMISSION_DENIED', 'You do not have permission to cancel bookings.', 'Ask an owner for booking access.');
  const b = await records.get(ctx, 'Booking', id);
  if (String(b.OwnerId) !== ctx.actor.userId && !has(ctx, 'booking.manageAll')) throw new OpsError('NOT_FOUND', 'That booking was not found.', 'Reload the page.');
  const token = signToken(MANAGE_PURPOSE, { b: id }, 300, ctx.now);
  return marketing.booking.cancelBooking(ctx.db, token, ctx.now);
}
