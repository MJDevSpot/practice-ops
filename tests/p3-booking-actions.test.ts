/** Package 3.S4: booking page settings actions (save page, slug clash, edit another's page, cancel booking). */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ctx } from '../src/platform/context';
import { create, get } from '../src/platform/records';
import * as ledger from '../src/platform/ledger';
import { addUser, world, type World } from './helpers';

// The actions import through the "@/" alias and read the signed-in user from screenCtx; the tests point both at a world().
let current: Ctx;
vi.mock('@/auth/session', () => ({ screenCtx: async () => current }));
vi.mock('@/services', async () => import('../src/services'));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

import * as actions from '../src/app/(app)/settings/booking/actions';

const SYS = { system: true } as const;
let w: World;
let seller: Ctx;
let rep: Ctx;
let plain: Ctx;
let ownerConn = '';
let sellerConn = '';
let opsEmailId = '';
let n = 0;
beforeAll(async () => {
  w = await world();
  seller = (await addUser(w, 'Seller', 'Sales')).ctx; // booking.manage, no manageAll
  rep = (await addUser(w, 'Rep', 'Sales')).ctx;
  plain = (await addUser(w, 'Plain', 'Contributor')).ctx; // no booking permissions
  const conn = (as: Ctx, name: string) =>
    create(w.owner, 'MailboxConnection', { Name: name, UserId: as.actor.userId, Provider: 'Google', EmailAddress: `${name}@example.test`, Status: 'Connected',
      GrantedScopes: 'openid https://www.googleapis.com/auth/calendar.events' }, SYS).then((r) => r.Id as string);
  ownerConn = await conn(w.owner, 'owner-cal');
  sellerConn = await conn(seller, 'seller-cal');
  const email = await create(w.owner, 'Email', { Name: 'Booking confirmed', Kind: 'Plain', Class: 'Operational', Subject: 'Booked' }, SYS);
  opsEmailId = email.Id as string;
});
beforeEach(() => { current = w.owner; });

type Res = { ok: true; data: any } | { ok: false; error: { code: string; message: string } };
const ok = (r: Res) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
const code = (r: Res) => (r.ok ? 'OK' : r.error.code);
const slug = () => `intro-${++n}-${Math.random().toString(36).slice(2, 6)}`;
const page = (over: Record<string, unknown> = {}) => ({ name: 'Intro call', slug: slug(), mailboxConnectionId: ownerConn, ...over });
const refused = ['NOT_FOUND', 'PERMISSION_DENIED'];

describe('save booking page', () => {
  it('creates a page with the form fields mapped onto the registry fields', async () => {
    const s = slug();
    const saved = ok(await actions.saveBookingPageAction(page({
      slug: s, durationMinutes: 45, bufferMinutes: 10, minNoticeMinutes: 120, maxDaysAhead: 21, location: 'Meet', status: 'Live', confirmEmailId: opsEmailId,
      availability: { timeZone: 'America/Chicago', windows: [{ day: 1, startMinute: 540, endMinute: 780 }] },
      questions: [{ id: 'topic', label: 'What would you like to cover?', required: true }],
    })));
    expect(saved).toMatchObject({ Slug: s, DurationMinutes: 45, BufferMinutes: 10, MinNoticeMinutes: 120, MaxDaysAhead: 21, Location: 'Meet', Status: 'Live', ConfirmEmailId: opsEmailId });
    expect(saved.OwnerId).toBe(w.owner.actor.userId);
    expect(saved.Availability.windows).toHaveLength(1);
    const edited = ok(await actions.saveBookingPageAction({ ...page({ slug: s }), id: saved.Id, durationMinutes: 60, status: 'Archived' }));
    expect(edited).toMatchObject({ Id: saved.Id, DurationMinutes: 60, Status: 'Archived' });
  });

  it('refuses a caller without booking.manage', async () => {
    current = plain;
    expect(code(await actions.saveBookingPageAction(page()))).toBe('PERMISSION_DENIED');
  });

  it('refuses a slug that another page already uses, and one that is not a slug', async () => {
    const s = slug();
    ok(await actions.saveBookingPageAction(page({ slug: s })));
    expect(code(await actions.saveBookingPageAction(page({ slug: s })))).toBe('CONFLICT');
    expect(code(await actions.saveBookingPageAction(page({ slug: 'Not A Slug!' })))).toBe('VALIDATION');
  });

  it('refuses a mailbox connection that belongs to someone else', async () => {
    current = seller;
    expect(code(await actions.saveBookingPageAction(page({ mailboxConnectionId: ownerConn })))).toBe('VALIDATION');
    expect(code(await actions.saveBookingPageAction(page({ mailboxConnectionId: sellerConn })))).toBe('OK');
  });
});

describe("editing another person's page", () => {
  it('is refused without booking.manageAll and leaves the page unchanged', async () => {
    const mine = ok(await actions.saveBookingPageAction(page({ name: 'Owner page' })));
    current = rep;
    const r = await actions.saveBookingPageAction({ ...page({ slug: mine.Slug }), id: mine.Id, name: 'Hijacked' });
    expect(refused).toContain(code(r));
    expect((await get(w.owner, 'BookingPage', mine.Id)).Name).toBe('Owner page');
  });

  it('is allowed with booking.manageAll', async () => {
    current = seller;
    const theirs = ok(await actions.saveBookingPageAction(page({ mailboxConnectionId: sellerConn, name: 'Seller page' })));
    current = w.owner; // the Owner preset holds booking.manageAll
    const edited = ok(await actions.saveBookingPageAction({ ...page({ slug: theirs.Slug, mailboxConnectionId: sellerConn }), id: theirs.Id, name: 'Renamed by owner' }));
    expect(edited.Name).toBe('Renamed by owner');
    expect(edited.OwnerId).toBe(seller.actor.userId);
  });
});

describe('cancel booking', () => {
  const book = async (pageRow: { Id: string; OwnerId: string }, status: string, day: number) => {
    const d = String(day).padStart(2, '0');
    const [id] = await ledger.append(w.owner, 'Booking', [{
      BookingPageId: pageRow.Id, OwnerId: pageRow.OwnerId, Source: 'Page', Status: status, StartAt: `2027-03-${d}T15:00:00Z`,
      EndAt: `2027-03-${d}T15:30:00Z`, DedupeKey: `s4-${++n}-${Math.random().toString(36).slice(2, 8)}`,
    }]);
    return id!;
  };

  it('lets the page owner cancel a Confirmed booking, once', async () => {
    current = seller;
    const p = ok(await actions.saveBookingPageAction(page({ mailboxConnectionId: sellerConn })));
    const id = await book(p, 'Confirmed', 3);
    expect(ok(await actions.cancelBookingAction(id))).toMatchObject({ cancelled: true });
    expect((await get(seller, 'Booking', id)).Status).toBe('Cancelled');
    expect(ok(await actions.cancelBookingAction(id))).toMatchObject({ cancelled: false });
  });

  it('refuses someone who does not own the booking and lacks manageAll, and leaves it Confirmed', async () => {
    current = seller;
    const p = ok(await actions.saveBookingPageAction(page({ mailboxConnectionId: sellerConn })));
    const id = await book(p, 'Confirmed', 4);
    current = rep;
    expect(refused).toContain(code(await actions.cancelBookingAction(id)));
    current = plain;
    expect(refused).toContain(code(await actions.cancelBookingAction(id)));
    expect((await get(w.owner, 'Booking', id)).Status).toBe('Confirmed');
  });

  it("lets a manageAll holder cancel anyone's booking", async () => {
    current = seller;
    const p = ok(await actions.saveBookingPageAction(page({ mailboxConnectionId: sellerConn })));
    const id = await book(p, 'Held', 5);
    current = w.owner;
    expect(ok(await actions.cancelBookingAction(id))).toMatchObject({ cancelled: true });
    expect((await get(w.owner, 'Booking', id)).Status).toBe('Cancelled');
  });
});
