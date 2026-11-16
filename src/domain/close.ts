/**
 * The monthly close. See docs/close-process.md for the definition this implements.
 *
 * Closing a month means: everything that happened is recorded (cutoff), revenue and cost sit in the right
 * month, cash agrees with the bank, someone has looked at the result, and then the period is locked so the
 * numbers cannot move. The system does the checking and asks the right person each question; a person, never
 * an agent on its own, makes the final decision to lock.
 */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, need, today, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { fmtHours } from '../platform/money';
import { OBJECTS } from '../platform/objects';
import { audit, create, hashOf, loadRaw, update } from '../platform/records';
import { projectFinancials, shapeFinancials } from './contracts';
import { addDays, getSettings, monthEnd, monthOf, monthStart, periodFor } from './core';
import { contractsWithoutInvoice, invoicesSynced, OVERDUE_REVIEW_DAYS, overdueInvoices } from './invoices';

export const CLOSE_STEPS = [
  { step: 1, name: 'Cutoff', purpose: 'Everything that happened in the month is recorded: time, expenses and deliveries.' },
  { step: 2, name: 'Revenue', purpose: 'Every active contract has earned what it should in this month, and nothing it should not.' },
  { step: 3, name: 'Cost', purpose: 'Every hour and every expense carries a cost.' },
  { step: 4, name: 'Cash and billing', purpose: 'Invoices are out, and the bank agrees with the books.' },
  { step: 5, name: 'Review', purpose: 'The results make sense before they are frozen.' },
  { step: 6, name: 'Lock', purpose: 'A person closes the month. Time, expenses and revenue freeze, and a snapshot is kept.' },
] as const;

interface Finding {
  key: string; step: number; kind: 'Check' | 'Question' | 'Attestation'; severity: 'Blocker' | 'Review';
  title: string; detail: string; assigneeId: string | null; choices?: string[]; noteRequired?: boolean; fixHref?: string; fingerprint: string;
}

export const monthLabel = (ym: string) => new Date(`${ym}-15T00:00:00Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const monthOnly = (ym: string) => new Date(`${ym}-15T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
const shortDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const YM = /^\d{4}-(0[1-9]|1[0-2])$/;

async function periodNamed(ctx: Ctx, ym: string): Promise<Row> {
  if (!YM.test(ym)) throw invalid(`"${ym}" is not a month.`, 'Use YYYY-MM, for example 2026-11.');
  if (ym > monthOf(today(ctx))) throw new OpsError('NOT_FOUND', `${monthLabel(ym)} has not started.`, 'Pick the current month or an earlier one.');
  return periodFor(ctx, monthStart(ym));
}

/** The person close questions fall to when no one more specific owns them: the first active user who may close periods. */
async function closerId(ctx: Ctx): Promise<string | null> {
  const [r] = await rows<{ id: string }>(ctx.db, sql`select u."id" from "permission_grant" g join "app_user" u on u."id" = g."user_id"
    where g."permission" = 'close.closePeriods' and not g."is_deleted" and not u."is_deleted" and u."is_active" order by u."created_date" limit 1`);
  return r?.id ?? null;
}

// ── Checks: what is true of the month right now ────────────────────────────────────────────────────
async function findings(ctx: Ctx, p: Row): Promise<Finding[]> {
  const ym = p.Name as string, from = p.StartDate as string, to = p.EndDate as string;
  const day = today(ctx);
  const ended = day > to;
  const month = monthOnly(ym);
  const closer = await closerId(ctx);
  const s = await getSettings(ctx);
  const out: Finding[] = [];
  const inMonth = (c: string) => sql`${sql.raw(c)} between ${from}::date and ${to}::date`;

  // Step 1. Cutoff
  const [unapproved] = await rows<{ n: string }>(ctx.db, sql`select count(*) as n from "time_entry" where ${inMonth('"work_date"')} and not "is_deleted" and "status" in ('Draft', 'Submitted')`);
  if (Number(unapproved!.n) > 0) {
    out.push({ key: 'time.unapproved', step: 1, kind: 'Check', severity: 'Blocker', assigneeId: closer, fixHref: '/time',
      title: `${plural(Number(unapproved!.n), 'time entry', 'time entries')} in ${month} ${Number(unapproved!.n) === 1 ? 'is' : 'are'} not approved`,
      detail: 'Only approved time counts toward cost. Approve or delete each entry.', fingerprint: unapproved!.n });
  }
  const timers = await rows<{ user_id: string; name: string; d: string }>(ctx.db, sql`select t."user_id", u."name", to_char(t."started_at", 'YYYY-MM-DD') as d
    from "running_timer" t join "app_user" u on u."id" = t."user_id" where not t."is_deleted" and t."started_at"::date <= ${to}::date`);
  for (const t of timers) {
    out.push({ key: `time.timer.${t.user_id}`, step: 1, kind: 'Check', severity: 'Blocker', assigneeId: t.user_id, fixHref: '/time',
      title: `${t.name} has a timer running since ${shortDay(t.d)}`, detail: 'Stop the timer so its time lands in the right month, or discard it.', fingerprint: t.d });
  }
  const [expUnapproved] = await rows<{ n: string }>(ctx.db, sql`select count(*) as n from "project_expense" where ${inMonth('"expense_date"')} and not "is_deleted" and "status" in ('Draft', 'Submitted')`);
  if (Number(expUnapproved!.n) > 0) {
    out.push({ key: 'expense.unapproved', step: 1, kind: 'Check', severity: 'Blocker', assigneeId: closer,
      title: `${plural(Number(expUnapproved!.n), 'expense')} in ${month} ${Number(expUnapproved!.n) === 1 ? 'is' : 'are'} not approved`,
      detail: 'Approve or delete each expense so cost is complete.', fingerprint: expUnapproved!.n });
  }
  if (ended) {
    // Ask each person about weekdays with nothing logged. Days before they joined are not theirs to explain.
    const people = await rows<{ id: string; name: string; joined: string }>(ctx.db, sql`select u."id", u."name", to_char(u."created_date", 'YYYY-MM-DD') as joined
      from "app_user" u where not u."is_deleted" and u."is_active"
        and exists (select 1 from "permission_grant" g where g."user_id" = u."id" and g."permission" = 'time.logOwn' and not g."is_deleted")`);
    const logged = await rows<{ user_id: string; d: string }>(ctx.db, sql`select "user_id", to_char("work_date", 'YYYY-MM-DD') as d from "time_entry"
      where ${inMonth('"work_date"')} and not "is_deleted" group by 1, 2`);
    const have = new Set(logged.map((l) => `${l.user_id}|${l.d}`));
    for (const u of people) {
      const missing: string[] = [];
      for (let d = from > u.joined ? from : u.joined; d <= to; d = addDays(d, 1)) {
        const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
        if (dow !== 0 && dow !== 6 && !have.has(`${u.id}|${d}`)) missing.push(d);
      }
      if (!missing.length) continue;
      const none = !logged.some((l) => l.user_id === u.id);
      out.push({ key: `time.gaps.${u.id}`, step: 1, kind: 'Question', severity: 'Blocker', assigneeId: u.id, fixHref: '/time',
        title: none ? `${u.name} logged no time in ${month}. Is that right?` : `${u.name} logged no time on ${plural(missing.length, 'weekday')} in ${month}. Is that right?`,
        detail: none ? 'If work happened, log it before the month is closed. After the close it can only be added as a prior-period adjustment.'
          : `Nothing is logged on ${missing.slice(0, 12).map(shortDay).join(', ')}${missing.length > 12 ? ` and ${missing.length - 12} more` : ''}. Log any missing time, or confirm there was none.`,
        choices: ['Yes, nothing to log on those days'], fingerprint: hashOf(missing).slice(0, 16) });
    }
  }

  // Step 2. Revenue
  const contracts = await rows<{ id: string; name: string; end_date: string | null; project_id: string; project_name: string; pm: string | null; capacity: string | null }>(ctx.db, sql`
    select c."id", c."name", to_char(c."end_date", 'YYYY-MM-DD') as end_date, p."id" as project_id, p."name" as project_name, p."project_manager_id" as pm, p."monthly_capacity_minutes" as capacity
    from "contract" c join "project" p on p."contract_id" = c."id" and not p."is_deleted"
    where not c."is_deleted" and c."status" = 'Active' and not coalesce(c."is_internal", false) and c."start_date" <= ${to}::date`);
  const fin = await projectFinancials(ctx, { from, to, system: true });
  const finBy = new Map(fin.projects.map((f) => [f.project.Id as string, f]));
  for (const c of contracts) {
    const f = finBy.get(c.project_id);
    const live = !c.end_date || c.end_date >= from;
    if (ended && live && (f?.revenue ?? 0) === 0) {
      out.push({ key: `revenue.none.${c.id}`, step: 2, kind: 'Question', severity: 'Blocker', assigneeId: c.pm ?? closer, fixHref: `/contracts/${c.id}`,
        title: `${c.name} earned no revenue in ${month}. Is that right?`,
        detail: 'The contract was active this month but nothing is scheduled or delivered. If the engagement ran, add or extend the contract line so the revenue is earned in this month.',
        choices: ['Correct, nothing earned this month'], fingerprint: 'none' });
    }
    if (ended && c.end_date && c.end_date <= to) {
      out.push({ key: `contract.ended.${c.id}`, step: 2, kind: 'Question', severity: 'Review', assigneeId: c.pm ?? closer, fixHref: `/contracts/${c.id}`,
        title: `${c.name} reached its end date on ${shortDay(c.end_date)} and is still active`,
        detail: 'If the work continues (a month-to-month engagement, for example), extend the end date and the contract line so next month earns revenue. If it is finished, mark the contract Completed.',
        choices: ['Leave it as it is for now'], fingerprint: c.end_date });
    }
    const cap = c.capacity == null ? null : Number(c.capacity);
    if (cap && f && f.minutes > cap) {
      out.push({ key: `capacity.${c.project_id}`, step: 2, kind: 'Question', severity: 'Review', assigneeId: c.pm ?? closer, fixHref: `/projects/${c.project_id}`,
        title: `${c.project_name} used ${fmtHours(f.minutes)} of ${fmtHours(cap)} included hours in ${month}`,
        detail: 'Work beyond the included capacity needs the client\'s written approval before it is billed. Say how the extra hours are being handled.',
        choices: ['Approved in writing; the extra will be billed', 'Absorbed; no extra billing'], fingerprint: String(f.minutes) });
    }
  }
  if (ended) {
    const undelivered = await rows<{ id: string; name: string; contract_id: string; contract: string; qty: string; delivered: string; pm: string | null }>(ctx.db, sql`
      select l."id", l."name", c."id" as contract_id, c."name" as contract, l."quantity" as qty, coalesce(l."quantity_delivered", 0) as delivered, p."project_manager_id" as pm
      from "contract_line_item" l join "contract" c on c."id" = l."contract_id" left join "project" p on p."id" = l."project_id"
      where not l."is_deleted" and not c."is_deleted" and c."status" = 'Active' and l."revenue_schedule" = 'As delivered' and l."unit" <> 'Hour'
        and coalesce(l."quantity_delivered", 0) < l."quantity" and coalesce(l."start_date", c."start_date") <= ${to}::date
        and not exists (select 1 from "project_revenue" r where r."contract_line_item_id" = l."id" and r."source" = 'Delivery' and not r."is_deleted" and ${inMonth('r."revenue_date"')})`);
    for (const l of undelivered) {
      out.push({ key: `revenue.delivery.${l.id}`, step: 2, kind: 'Question', severity: 'Review', assigneeId: l.pm ?? closer, fixHref: `/contracts/${l.contract_id}`,
        title: `Was any "${l.name}" delivered in ${month}?`,
        detail: `${l.contract}: ${Number(l.delivered) / 100} of ${Number(l.qty) / 100} delivered so far, and no delivery is recorded this month. Record a delivery if one happened; it earns the revenue.`,
        choices: ['None delivered this month'], fingerprint: l.delivered });
    }
  }

  // Step 3. Cost
  const [noRate] = await rows<{ n: string }>(ctx.db, sql`select count(*) as n from "time_entry" where ${inMonth('"work_date"')} and not "is_deleted" and "cost_amount" is null`);
  if (Number(noRate!.n) > 0) {
    out.push({ key: 'cost.norate', step: 3, kind: 'Check', severity: 'Blocker', assigneeId: closer, fixHref: '/settings',
      title: `${plural(Number(noRate!.n), 'time entry', 'time entries')} in ${month} ${Number(noRate!.n) === 1 ? 'has' : 'have'} no cost`,
      detail: 'The person had no cost rate on the work date. Set a rate that starts on or before those dates, then change the date on each entry and change it back so the rate is picked up.', fingerprint: noRate!.n });
  }
  if (ended) {
    const long = await rows<{ user_id: string; name: string; d: string; minutes: string }>(ctx.db, sql`select t."user_id", u."name", to_char(t."work_date", 'YYYY-MM-DD') as d, sum(t."duration_minutes") as minutes
      from "time_entry" t join "app_user" u on u."id" = t."user_id" where ${inMonth('t."work_date"')} and not t."is_deleted" group by 1, 2, 3
      having sum(t."duration_minutes") > ${s.longDayHours * 60} order by 3`);
    const byUser = new Map<string, typeof long>();
    for (const l of long) byUser.set(l.user_id, [...(byUser.get(l.user_id) ?? []), l]);
    for (const [userId, days] of byUser) {
      out.push({ key: `cost.longday.${userId}`, step: 3, kind: 'Question', severity: 'Review', assigneeId: userId, fixHref: '/time',
        title: `${days[0]!.name} logged more than ${s.longDayHours} hours on ${plural(days.length, 'day')} in ${month}. Are those right?`,
        detail: days.map((d) => `${shortDay(d.d)}: ${fmtHours(Number(d.minutes))}`).join(', '),
        choices: ['Yes, those hours are right'], fingerprint: hashOf(days.map((d) => [d.d, d.minutes])).slice(0, 16) });
    }
    const [noReceipt] = await rows<{ n: string }>(ctx.db, sql`select count(*) as n from "project_expense" where ${inMonth('"expense_date"')} and not "is_deleted" and coalesce("receipt_url", '') = ''`);
    if (Number(noReceipt!.n) > 0) {
      out.push({ key: 'expense.noreceipt', step: 3, kind: 'Question', severity: 'Review', assigneeId: closer,
        title: `${plural(Number(noReceipt!.n), 'expense')} in ${month} ${Number(noReceipt!.n) === 1 ? 'has' : 'have'} no receipt link. Is the receipt on file?`,
        detail: 'Add a receipt link to each expense, or confirm the receipts are kept somewhere else.', choices: ['Receipts are on file elsewhere'], fingerprint: noReceipt!.n });
    }
  }

  // Steps 4 and 5 need a finished month.
  if (ended) {
    const earningRows = [...new Map(contracts.filter((c) => (finBy.get(c.project_id)?.revenue ?? 0) !== 0).map((c) => [c.id, c])).values()];
    const earning = earningRows.map((c) => c.name);
    const synced = await invoicesSynced(ctx);
    if (earning.length) {
      // A person always confirms the month's invoices went out. Mirrored invoices sharpen the question and can add a
      // blocker of their own, but they never answer it: an engagement billed in advance is invoiced the month before,
      // so "an invoice exists nearby" is not proof that this month's was sent.
      let known = '';
      let fp = hashOf(earning).slice(0, 12);
      if (synced) {
        const ids = earningRows.map((c) => c.id);
        const notThisMonth = await contractsWithoutInvoice(ctx, ids, from, to);
        const notNearby = await contractsWithoutInvoice(ctx, ids, monthStart(monthOf(addDays(from, -1))), to);
        const names = (list: string[]) => earningRows.filter((c) => list.includes(c.id)).map((c) => c.name);
        const missing = names(notNearby);
        if (missing.length) {
          out.push({ key: 'cash.invoices.missing', step: 4, kind: 'Check', severity: 'Blocker', assigneeId: closer, fixHref: `/financials/bank/customers`,
            title: `${plural(missing.length, 'contract')} earning revenue in ${month} ${missing.length === 1 ? 'has' : 'have'} no invoice`,
            detail: `No Mercury invoice dated in ${month} or the month before is linked to: ${missing.join(', ')}. Send the invoice from Mercury and sync, or link an invoice that was sent to its contract.`,
            fingerprint: hashOf(missing).slice(0, 16) });
        }
        const elsewhere = names(notThisMonth.filter((id) => !notNearby.includes(id)));
        known = elsewhere.length
          ? ` Mercury shows no invoice dated in ${month} for: ${elsewhere.join(', ')}; the latest is from the month before, which is right only if that engagement is billed in advance.`
          : ' Mercury shows an invoice dated this month for each of them.';
        fp = hashOf([earning, notThisMonth]).slice(0, 12);
      }
      out.push({ key: 'cash.invoices', step: 4, kind: 'Attestation', severity: 'Blocker', assigneeId: closer,
        title: `Have all invoices for ${month} gone out from Mercury?`,
        detail: `Contracts that earned revenue this month: ${earning.join(', ')}.${known} Engagements billed in advance should also have next month's invoice out.`,
        choices: ['Yes, all sent'], fingerprint: `v${p.Version}|${fp}` });
    }
    // Mercury Books is the ledger of record: it categorizes and reconciles every transaction. Practice Ops asks for that to
    // be confirmed, and itself checks only what Books cannot know: which contract each client payment belongs to.
    out.push({ key: 'books.closed', step: 4, kind: 'Attestation', severity: 'Blocker', assigneeId: closer,
      title: `Is ${month} reconciled and closed in Mercury Books?`,
      detail: 'In Mercury, open Books, then Reconciliation: the month should show as reconciled with a $0.00 difference. Then set the close date under Settings, Books Details to the last day of the month.',
      choices: ['Yes, reconciled and closed in Books'], fingerprint: `v${p.Version}` });
    const [bank] = await rows<{ synced: string | null }>(ctx.db, sql`select to_char(max("last_sync_date") at time zone 'UTC', 'YYYY-MM-DD') as synced from "bank_account" where not "is_deleted"`);
    if (bank?.synced) {
      const href = `/financials/bank?period=${ym}`;
      if (bank.synced <= to) {
        out.push({ key: 'bank.stale', step: 4, kind: 'Check', severity: 'Blocker', assigneeId: closer, fixHref: href,
          title: `Mercury was last synced on ${shortDay(bank.synced)}, before ${month} was over`, detail: 'Sync again so every payment received in the month is in.', fingerprint: bank.synced });
      }
      // Money received on a bank account (not the card) is the only thing that must be matched here.
      const [un] = await rows<{ n: string }>(ctx.db, sql`select count(*) as n from "bank_transaction" t join "bank_account" a on a."id" = t."bank_account_id"
        where ${inMonth('t."transaction_date"')} and not t."is_deleted" and t."status" = 'Posted' and t."match_status" = 'Unmatched' and t."amount" > 0 and coalesce(a."kind", '') <> 'credit'`);
      if (Number(un!.n) > 0) {
        out.push({ key: 'bank.unmatched', step: 4, kind: 'Check', severity: 'Blocker', assigneeId: closer, fixHref: href,
          title: `${plural(Number(un!.n), 'payment')} received in ${month} ${Number(un!.n) === 1 ? 'is' : 'are'} not matched to a contract`,
          detail: 'Match each one to the contract it was collected for, or give it a reason such as Owner contribution or Refund. Money going out is categorized in Mercury Books and needs nothing here.', fingerprint: un!.n });
      }
      const [unpaid] = await rows<{ n: string }>(ctx.db, sql`select count(*) as n from "project_expense" e where ${inMonth('e."expense_date"')} and not e."is_deleted"
        and not exists (select 1 from "bank_match" m where m."project_expense_id" = e."id" and not m."is_deleted")`);
      if (Number(unpaid!.n) > 0) {
        out.push({ key: 'bank.expenses', step: 4, kind: 'Question', severity: 'Review', assigneeId: closer, fixHref: href,
          title: `${plural(Number(unpaid!.n), 'expense')} in ${month} ${Number(unpaid!.n) === 1 ? 'has' : 'have'} no bank transaction. ${Number(unpaid!.n) === 1 ? 'Was it' : 'Were they'} paid another way?`,
          detail: 'A project expense paid from Mercury should be matched to its transaction. If it was paid from somewhere else, say so.', choices: ['Yes, paid outside Mercury'], fingerprint: unpaid!.n });
      }
    }

    if (synced) {
      const late = await overdueInvoices(ctx, to);
      if (late.length) {
        out.push({ key: 'review.overdue', step: 5, kind: 'Question', severity: 'Review', assigneeId: closer, fixHref: `/financials/bank?period=${ym}#receivables`,
          title: `${plural(late.length, 'invoice')} ${late.length === 1 ? 'is' : 'are'} more than ${OVERDUE_REVIEW_DAYS} days overdue. ${late.length === 1 ? 'Is it' : 'Are they'} being followed up?`,
          detail: `${late.slice(0, 12).map((l) => `Invoice ${l.number}${l.customer ? ` (${l.customer})` : ''}, due ${shortDay(l.due)}`).join('; ')}${late.length > 12 ? `; and ${late.length - 12} more` : ''}. Revenue already earned is not changed by this; it is a question of collecting it.`,
          choices: ['Yes, being followed up'], fingerprint: hashOf(late.map((l) => l.id)).slice(0, 16) });
      }
    }

    const prior = await rows<{ project_id: string; revenue: string; margin: string }>(ctx.db, sql`select f."project_id", f."revenue", f."margin" from "project_financials" f
      join "financial_period" fp on fp."id" = f."financial_period_id" where f."is_current" and not f."is_deleted" and fp."name" = ${monthOf(addDays(from, -1))}`);
    const priorBy = new Map(prior.map((r) => [r.project_id, Number(r.revenue) ? Math.round((Number(r.margin) / Number(r.revenue)) * 1000) / 10 : null]));
    const internal = new Set((await rows<{ id: string }>(ctx.db, sql`select p."id" from "project" p join "contract" c on c."id" = p."contract_id" where coalesce(c."is_internal", false)`)).map((r) => r.id));
    for (const f of fin.projects) {
      const id = f.project.Id as string;
      if (internal.has(id) || ((f.revenue ?? 0) === 0 && (f.totalCost ?? 0) === 0)) continue;
      const was = priorBy.get(id);
      const why = (f.margin ?? 0) < 0 ? `cost more than it earned in ${month}`
        : (f.revenue ?? 0) > 0 && (f.totalCost ?? 0) === 0 ? `earned revenue in ${month} with no time or expenses against it`
        : was != null && f.marginPercent != null && Math.abs(f.marginPercent - was) >= 20 ? `went from a ${was}% margin to ${f.marginPercent}% in ${month}` : null;
      if (!why) continue;
      out.push({ key: `review.margin.${id}`, step: 5, kind: 'Question', severity: 'Review', assigneeId: closer, fixHref: `/projects/${id}`, noteRequired: true,
        title: `${f.project.Name} ${why}. Is that expected?`,
        detail: 'Check for missing time, a missing expense, or revenue in the wrong month. If it is right, say why in a sentence; the note is kept with the closed month.',
        choices: ['Expected'], fingerprint: `${f.marginPercent}|${f.minutes}` });
    }
  }
  return out;
}

/**
 * Runs every check for a month and brings its checklist up to date. New findings become open items; findings that
 * are gone pass on their own; an answered item reopens only when the facts behind it change.
 */
export async function runCloseChecks(ctx: Ctx, ym: string, opts: { system?: boolean } = {}) {
  if (!opts.system) need(ctx, 'close.closePeriods', 'run the close checks');
  return withTx(ctx, async (tx0) => {
    const tx: Ctx = { ...tx0, channel: opts.system ? 'Job' : tx0.channel, clientName: opts.system ? 'close-checks' : tx0.clientName };
    await tx.db.execute(sql`select pg_advisory_xact_lock(hashtext(${`close:${ym}`}))`);
    const p = await periodNamed(tx, ym);
    if (p.Status === 'Closed') return { period: ym, opened: 0, passed: 0, reopened: 0 };
    const found = await findings(tx, p);
    const existing = await rows<{ id: string; key: string; status: string; fingerprint: string | null }>(tx.db, sql`select "id", "key", "status", "fingerprint" from "close_item" where "financial_period_id" = ${p.Id} and not "is_deleted"`);
    const byKey = new Map(existing.map((e) => [e.key, e]));
    let opened = 0, passed = 0, reopened = 0;
    for (const f of found) {
      const fields = { Name: f.title, Step: f.step, Kind: f.kind, Severity: f.severity, AssigneeId: f.assigneeId, Detail: f.detail, FixHref: f.fixHref ?? null,
        Options: { choices: f.choices ?? [], noteRequired: !!f.noteRequired }, Fingerprint: String(f.fingerprint) };
      const e = byKey.get(f.key);
      byKey.delete(f.key);
      if (!e) { await create(tx, 'CloseItem', { ...fields, FinancialPeriodId: p.Id, Key: f.key, Status: 'Open' }, { system: true }); opened++; continue; }
      const changed = e.fingerprint !== String(f.fingerprint);
      if (e.status === 'Open') { if (changed) await update(tx, 'CloseItem', e.id, fields, { system: true }); continue; }
      // Passed items that came back, and answered or waived items whose facts moved, need a fresh look.
      if (e.status === 'Passed' || changed) { await update(tx, 'CloseItem', e.id, { ...fields, Status: 'Open' }, { system: true }); reopened++; }
    }
    for (const e of byKey.values()) {
      if (e.status === 'Open') { await update(tx, 'CloseItem', e.id, { Status: 'Passed' }, { system: true }); passed++; }
    }
    const ended = today(tx) > p.EndDate;
    await update(tx, 'FinancialPeriod', p.Id, {
      LastCheckedDate: tx.now.toISOString(),
      ...(ended && p.Status === 'Open' ? { Status: 'In review', CloseStartedDate: tx.now.toISOString() } : {}),
    }, { system: true });
    return { period: ym, opened, passed, reopened };
  });
}

/** Keeps finished, unclosed months current without anyone pressing a button. Cheap when nothing is due. */
export async function ensureCloseChecks(ctx: Ctx, opts: { includeCurrent?: boolean } = {}): Promise<void> {
  const day = today(ctx);
  const due = await rows<{ name: string }>(ctx.db, sql`select "name" from "financial_period" where not "is_deleted" and "status" <> 'Closed'
    and ("end_date" < ${day}::date ${opts.includeCurrent ? sql`or "name" = ${monthOf(day)}` : sql``})
    and ("last_checked_date" is null or "last_checked_date" < ${new Date(ctx.now.getTime() - 20 * 60000).toISOString()}::timestamptz) order by "name" limit 6`);
  for (const d of due) await runCloseChecks(ctx, d.name, { system: true });
}

const ITEM_COLS = sql`i."id" as "Id", i."name" as "Name", i."key" as "Key", i."step" as "Step", i."kind" as "Kind", i."severity" as "Severity", i."status" as "Status",
  i."assignee_id" as "AssigneeId", u."name" as "AssigneeName", i."detail" as "Detail", i."options" as "Options", i."fix_href" as "FixHref", i."answer" as "Answer",
  i."answer_note" as "AnswerNote", a."name" as "AnsweredByName", to_char(i."answered_date" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "AnsweredDate", fp."name" as "Period"`;
const ITEM_FROM = sql`from "close_item" i join "financial_period" fp on fp."id" = i."financial_period_id"
  left join "app_user" u on u."id" = i."assignee_id" left join "app_user" a on a."id" = i."answered_by_id"`;

/** Open close questions waiting on the caller, oldest month first. Anyone can see their own. */
export async function myCloseQuestions(ctx: Ctx): Promise<Row[]> {
  return rows(ctx.db, sql`select ${ITEM_COLS} ${ITEM_FROM} where not i."is_deleted" and i."status" = 'Open' and i."assignee_id" = ${ctx.actor.userId}
    and fp."status" <> 'Closed' and fp."end_date" < ${today(ctx)}::date order by fp."name", i."step", i."created_date"`);
}

export async function closeStatus(ctx: Ctx, ym: string) {
  need(ctx, 'close.viewReports', 'view the close');
  const p = await periodNamed(ctx, ym);
  const items = await rows(ctx.db, sql`select ${ITEM_COLS} ${ITEM_FROM} where not i."is_deleted" and i."financial_period_id" = ${p.Id} order by i."step", i."created_date"`);
  const open = items.filter((i) => i.Status === 'Open');
  const ended = today(ctx) > p.EndDate;
  return {
    period: { Id: p.Id, Name: p.Name, Label: monthLabel(p.Name), Status: p.Status, Version: p.Version, StartDate: p.StartDate, EndDate: p.EndDate,
      ClosedDate: p.ClosedDate, ReopenReason: p.ReopenReason, LastCheckedDate: p.LastCheckedDate },
    ended,
    steps: CLOSE_STEPS.map((st) => {
      const mine = items.filter((i) => i.Step === st.step);
      const state = st.step === 6 ? (p.Status === 'Closed' ? 'Done' : open.length === 0 && ended ? 'Ready' : 'Waiting')
        : mine.some((i) => i.Status === 'Open') ? 'Open' : p.Status === 'Closed' || p.LastCheckedDate ? 'Done' : 'Not checked';
      return { ...st, state, items: mine };
    }),
    openCount: open.length,
    waitingOn: [...new Set(open.map((i) => i.AssigneeName ?? 'Unassigned'))],
    readyToClose: p.Status !== 'Closed' && ended && open.length === 0 && !!p.LastCheckedDate,
    nextAction: p.Status === 'Closed' ? `${monthLabel(ym)} is closed.`
      : !ended ? `${monthLabel(ym)} is still in progress. It can be closed from ${shortDay(addDays(p.EndDate, 1))}.`
      : open.length ? `${plural(open.length, 'item')} to resolve before ${monthLabel(ym)} can be closed.`
      : `Everything is resolved. A person with the "Close periods" permission can close ${monthLabel(ym)}.`,
  };
}

async function loadItem(ctx: Ctx, id: string): Promise<Row> {
  const item = await loadRaw(ctx, OBJECTS.CloseItem!, id, { unscoped: true });
  if (!item) throw new OpsError('NOT_FOUND', `No close item ${id}.`, 'Use get_close_status to list the items and their Ids.');
  const period = (await loadRaw(ctx, OBJECTS.FinancialPeriod!, item.FinancialPeriodId, { unscoped: true }))!;
  if (period.Status === 'Closed') throw new OpsError('PERIOD_CLOSED', `${monthLabel(period.Name)} is closed, so its checklist cannot change.`, 'Reopen the period first.');
  if (item.Status !== 'Open') throw new OpsError('CONFLICT', `That item is already ${String(item.Status).toLowerCase()}.`);
  return item;
}

/** A person answers a question or confirms an attestation. The answer is kept with the month and audited. */
export async function answerCloseItem(ctx: Ctx, input: { id: string; answer: string; note?: string }) {
  return withTx(ctx, async (tx) => {
    const item = await loadItem(tx, input.id);
    if (item.AssigneeId !== tx.actor.userId && !has(tx, 'close.closePeriods')) {
      throw new OpsError('PERMISSION_DENIED', 'This question was asked of someone else.', 'The person it is assigned to, or someone who can close periods, can answer it.');
    }
    if (item.Kind === 'Check') throw invalid('This item is a check, not a question. It passes on its own once the data is fixed.', item.Detail ?? undefined);
    const choices: string[] = item.Options?.choices ?? [];
    if (choices.length && !choices.includes(input.answer)) throw invalid('That is not one of the answers offered.', `Choose one of: ${choices.join(' | ')}`);
    const note = input.note?.trim();
    if (item.Options?.noteRequired && !note) throw invalid('This one needs a short explanation.', 'Add a note saying why the result is expected.');
    const saved = await update(tx, 'CloseItem', item.Id, { Status: 'Answered', Answer: input.answer, AnswerNote: note ?? null, AnsweredById: tx.actor.userId, AnsweredDate: tx.now.toISOString() }, { system: true });
    return { item: saved };
  });
}

/** Sets a close item aside with a reason. A human decision reserved for people who can close periods. */
export async function waiveCloseItem(ctx: Ctx, input: { id: string; reason: string }) {
  need(ctx, 'close.closePeriods', 'waive a close item');
  if (!input.reason?.trim()) throw invalid('A waiver needs a reason.', 'Say why this item does not need to hold up the close.');
  return withTx(ctx, async (tx) => {
    const item = await loadItem(tx, input.id);
    const saved = await update(tx, 'CloseItem', item.Id, { Status: 'Waived', Answer: 'Waived', AnswerNote: input.reason.trim(), AnsweredById: tx.actor.userId, AnsweredDate: tx.now.toISOString() }, { system: true });
    return { item: saved };
  });
}

// ── Lock and reopen ────────────────────────────────────────────────────────────────────────────────
/** What closing would do, in plain words, for the person who has to confirm it. */
export async function closePreview(ctx: Ctx, ym: string) {
  need(ctx, 'close.closePeriods');
  const st = await closeStatus({ ...ctx, actor: { ...ctx.actor, grants: new Map([...ctx.actor.grants, ['close.viewReports', 'All']]) } }, ym);
  const fin = await projectFinancials(ctx, { from: st.period.StartDate, to: st.period.EndDate, system: true });
  const [counts] = await rows<{ entries: string; expenses: string }>(ctx.db, sql`select
    (select count(*) from "time_entry" where "work_date" between ${st.period.StartDate}::date and ${st.period.EndDate}::date and not "is_deleted") as entries,
    (select count(*) from "project_expense" where "expense_date" between ${st.period.StartDate}::date and ${st.period.EndDate}::date and not "is_deleted") as expenses`);
  return {
    action: `Close ${st.period.Label}${st.period.Version > 0 ? ` again (version ${st.period.Version + 1})` : ''}`,
    readyToClose: st.readyToClose, openItems: st.steps.flatMap((s) => s.items).filter((i) => i.Status === 'Open').map((i) => i.Name),
    locks: `${plural(Number(counts!.entries), 'time entry', 'time entries')} and ${plural(Number(counts!.expenses), 'expense')}`,
    totals: shapeFinancials({ revenue: fin.total.revenue ?? 0, laborCost: fin.total.laborCost ?? 0, expenseCost: fin.total.expenseCost ?? 0, minutes: fin.total.minutes, billableMinutes: fin.total.billableMinutes },
      has(ctx, 'money.viewRevenue'), has(ctx, 'money.viewCost')),
    effect: 'Time, expenses and revenue in the month are locked and a snapshot is stored. Later corrections go in as prior-period adjustments, or the period is reopened with a reason.',
  };
}

/** Locks a month. A human decision: every checklist item must be resolved first. */
export async function closePeriod(ctx: Ctx, ym: string) {
  need(ctx, 'close.closePeriods', 'close a period');
  return withTx(ctx, async (tx) => {
    await runCloseChecks(tx, ym, { system: true });
    const p = await periodNamed(tx, ym);
    const label = monthLabel(ym);
    if (p.Status === 'Closed') throw new OpsError('CONFLICT', `${label} is already closed.`);
    if (today(tx) <= p.EndDate) throw invalid(`${label} has not ended, so it cannot be closed yet.`, `Close it on or after ${shortDay(addDays(p.EndDate, 1))}.`);
    const earlier = await rows<{ name: string }>(tx.db, sql`select fp."name" from "financial_period" fp where not fp."is_deleted" and fp."status" <> 'Closed' and fp."end_date" < ${p.StartDate}::date
      and (exists (select 1 from "time_entry" t where t."work_date" between fp."start_date" and fp."end_date" and not t."is_deleted")
        or exists (select 1 from "project_revenue" r where r."revenue_date" between fp."start_date" and fp."end_date" and not r."is_deleted")
        or exists (select 1 from "project_expense" e where e."expense_date" between fp."start_date" and fp."end_date" and not e."is_deleted")) order by 1`);
    if (earlier.length) throw invalid(`Close ${earlier.map((e) => monthLabel(e.name)).join(', ')} first.`, 'Months close in order, so a later month never rests on an open one.');
    const open = await rows<{ name: string }>(tx.db, sql`select "name" from "close_item" where "financial_period_id" = ${p.Id} and not "is_deleted" and "status" = 'Open' order by "step"`);
    if (open.length) throw invalid(`${plural(open.length, 'item')} still open for ${label}.`, 'Resolve, answer or waive each one, then close.', { open: open.map((o) => o.name) });

    const version = Number(p.Version ?? 0) + 1;
    const fin = await projectFinancials(tx, { from: p.StartDate, to: p.EndDate, system: true });
    const active = fin.projects.filter((f) => f.minutes !== 0 || (f.revenue ?? 0) !== 0 || (f.totalCost ?? 0) !== 0);
    await tx.db.execute(sql`update "project_financials" set "is_current" = false, "system_modstamp" = now() where "financial_period_id" = ${p.Id} and "is_current"`);
    const stamp = tx.now.toISOString();
    const snapshot: unknown[] = [];
    for (const f of active) {
      const row = { ProjectId: f.project.Id, FinancialPeriodId: p.Id, PeriodVersion: version, IsCurrent: true, Revenue: f.revenue ?? 0, LaborCost: f.laborCost ?? 0,
        ExpenseCost: f.expenseCost ?? 0, TotalCost: f.totalCost ?? 0, Margin: f.margin ?? 0, Minutes: f.minutes, BillableMinutes: f.billableMinutes, SnapshotDate: stamp };
      await create(tx, 'ProjectFinancials', { Name: `${f.project.Name} ${ym} v${version}`, ...row }, { system: true });
      snapshot.push(row);
    }
    // Cost rows: labor per project and person, expenses per project and category. Each locked record points at its row.
    const labor = await rows<{ project_id: string; user_id: string; minutes: string; amount: string }>(tx.db, sql`select "project_id", "user_id", sum("duration_minutes") as minutes, coalesce(sum("cost_amount"), 0) as amount
      from "time_entry" where "work_date" between ${p.StartDate}::date and ${p.EndDate}::date and not "is_deleted" and "status" in ('Approved', 'Locked') group by 1, 2`);
    for (const l of labor) {
      const c = await create(tx, 'ProjectCost', { Name: `Labor ${ym} v${version}`, ProjectId: l.project_id, FinancialPeriodId: p.Id, PeriodVersion: version, CostType: 'Labor', UserId: l.user_id, Minutes: Number(l.minutes), Amount: Number(l.amount) }, { system: true });
      await tx.db.execute(sql`update "time_entry" set "status" = 'Locked', "project_cost_id" = ${c.Id}, "system_modstamp" = now()
        where "work_date" between ${p.StartDate}::date and ${p.EndDate}::date and not "is_deleted" and "status" = 'Approved' and "project_id" = ${l.project_id} and "user_id" = ${l.user_id}`);
    }
    const spend = await rows<{ project_id: string; category: string | null; amount: string }>(tx.db, sql`select "project_id", "category", sum("amount") as amount
      from "project_expense" where "expense_date" between ${p.StartDate}::date and ${p.EndDate}::date and not "is_deleted" and "status" in ('Approved', 'Locked') group by 1, 2`);
    for (const e of spend) {
      const c = await create(tx, 'ProjectCost', { Name: `Expense ${ym} v${version}`, ProjectId: e.project_id, FinancialPeriodId: p.Id, PeriodVersion: version, CostType: 'Expense', ExpenseCategory: e.category, Amount: Number(e.amount) }, { system: true });
      await tx.db.execute(sql`update "project_expense" set "status" = 'Locked', "project_cost_id" = ${c.Id}, "system_modstamp" = now()
        where "expense_date" between ${p.StartDate}::date and ${p.EndDate}::date and not "is_deleted" and "status" = 'Approved' and "project_id" = ${e.project_id} and "category" is not distinct from ${e.category}`);
    }
    await tx.db.execute(sql`update "project_revenue" set "status" = 'Recognized', "system_modstamp" = now()
      where "revenue_date" between ${p.StartDate}::date and ${p.EndDate}::date and not "is_deleted" and "status" = 'Scheduled'`);
    const totals = { TotalRevenue: fin.total.revenue ?? 0, TotalCost: fin.total.totalCost ?? 0, Margin: fin.total.margin ?? 0 };
    const before = { Status: p.Status, Version: p.Version };
    const closed = await update(tx, 'FinancialPeriod', p.Id, { Status: 'Closed', Version: version, ClosedDate: stamp, ClosedById: tx.actor.userId, ...totals, Checksum: hashOf({ ym, version, snapshot }) }, { system: true });
    await audit(tx, 'Close', OBJECTS.FinancialPeriod!, p.Id, ym, before, { Status: 'Closed', Version: version });
    return { period: ym, label, version, projects: active.length, lockedTimeGroups: labor.length, checksum: closed.Checksum };
  });
}

/** Reopens a closed month with a reason. The old snapshot is kept; the next close writes a new version. */
export async function reopenPeriod(ctx: Ctx, input: { period: string; reason: string }) {
  need(ctx, 'close.reopenPeriods', 'reopen a period');
  if ((input.reason ?? '').trim().length < 5) throw invalid('Reopening needs a reason.', 'Say what has to be corrected; the reason is kept in the audit log.');
  return withTx(ctx, async (tx) => {
    const p = await periodNamed(tx, input.period);
    if (p.Status !== 'Closed') throw new OpsError('CONFLICT', `${monthLabel(input.period)} is not closed.`);
    await tx.db.execute(sql`select set_config('ops.allow_locked', 'on', true)`);
    await tx.db.execute(sql`update "time_entry" set "status" = 'Approved', "system_modstamp" = now() where "work_date" between ${p.StartDate}::date and ${p.EndDate}::date and "status" = 'Locked'`);
    await tx.db.execute(sql`update "project_expense" set "status" = 'Approved', "system_modstamp" = now() where "expense_date" between ${p.StartDate}::date and ${p.EndDate}::date and "status" = 'Locked'`);
    await tx.db.execute(sql`select set_config('ops.allow_locked', 'off', true)`);
    await tx.db.execute(sql`update "project_revenue" set "status" = 'Scheduled', "system_modstamp" = now() where "revenue_date" between ${p.StartDate}::date and ${p.EndDate}::date and not "is_deleted" and "status" = 'Recognized'`);
    await update(tx, 'FinancialPeriod', p.Id, { Status: 'In review', ReopenedDate: tx.now.toISOString(), ReopenedById: tx.actor.userId, ReopenReason: input.reason.trim(), LastCheckedDate: null }, { system: true });
    await audit(tx, 'Reopen', OBJECTS.FinancialPeriod!, p.Id, input.period, { Status: 'Closed', Version: p.Version }, { Status: 'In review', ReopenReason: input.reason.trim() });
    await runCloseChecks(tx, input.period, { system: true });
    return { period: input.period, label: monthLabel(input.period), version: p.Version, nextVersion: Number(p.Version) + 1 };
  });
}

// ── Reports ────────────────────────────────────────────────────────────────────────────────────────
/** Results for one month by project. A closed month reads its frozen snapshot; an open month is calculated live. */
export async function periodReport(ctx: Ctx, ym: string) {
  need(ctx, 'close.viewReports', 'view financial reports');
  const p = await periodNamed(ctx, ym);
  const seeRev = has(ctx, 'money.viewRevenue'), seeCost = has(ctx, 'money.viewCost');
  if (p.Status !== 'Closed') {
    const live = await projectFinancials(ctx, { from: p.StartDate, to: p.EndDate, system: true });
    const shaped = (v: { revenue: number | null; laborCost: number | null; expenseCost: number | null; minutes: number; billableMinutes: number }) =>
      shapeFinancials({ revenue: v.revenue ?? 0, laborCost: v.laborCost ?? 0, expenseCost: v.expenseCost ?? 0, minutes: v.minutes, billableMinutes: v.billableMinutes }, seeRev, seeCost);
    return { period: ym, label: monthLabel(ym), status: p.Status as string, basis: 'Live: calculated now from approved time, expenses and the revenue schedule.', version: p.Version as number,
      projects: live.projects.filter((f) => f.minutes !== 0 || (f.revenue ?? 0) !== 0 || (f.totalCost ?? 0) !== 0).map((f) => ({ Id: f.project.Id as string, Name: f.project.Name as string, ...shaped(f) })),
      total: shaped(live.total) };
  }
  const snap = await rows<{ id: string; name: string; revenue: string; labor: string; expense: string; minutes: string; billable: string }>(ctx.db, sql`select pr."id", pr."name", f."revenue", f."labor_cost" as labor, f."expense_cost" as expense, f."minutes", f."billable_minutes" as billable
    from "project_financials" f join "project" pr on pr."id" = f."project_id" where f."financial_period_id" = ${p.Id} and f."is_current" and not f."is_deleted" order by pr."name"`);
  const vals = snap.map((r) => ({ Id: r.id, Name: r.name, revenue: Number(r.revenue), laborCost: Number(r.labor), expenseCost: Number(r.expense), minutes: Number(r.minutes), billableMinutes: Number(r.billable) }));
  const sum = (k: 'revenue' | 'laborCost' | 'expenseCost' | 'minutes' | 'billableMinutes') => vals.reduce((n, v) => n + v[k], 0);
  return { period: ym, label: monthLabel(ym), status: 'Closed', basis: `Frozen snapshot, version ${p.Version}.`, version: p.Version as number,
    projects: vals.map((v) => ({ Id: v.Id, Name: v.Name, ...shapeFinancials(v, seeRev, seeCost) })),
    total: shapeFinancials({ revenue: sum('revenue'), laborCost: sum('laborCost'), expenseCost: sum('expenseCost'), minutes: sum('minutes'), billableMinutes: sum('billableMinutes') }, seeRev, seeCost) };
}

/** Every month up to the current one, newest first, with how many close items are open. */
export async function listPeriods(ctx: Ctx) {
  need(ctx, 'close.viewReports', 'view periods');
  await periodFor(ctx, today(ctx));
  const seeRev = has(ctx, 'money.viewRevenue'), seeCost = has(ctx, 'money.viewCost');
  const found = await rows<{ name: string; status: string; version: number; revenue: string | null; cost: string | null; margin: string | null; open: string; ended: boolean }>(ctx.db, sql`
    select fp."name", fp."status", fp."version", fp."total_revenue" as revenue, fp."total_cost" as cost, fp."margin",
      (select count(*) from "close_item" i where i."financial_period_id" = fp."id" and not i."is_deleted" and i."status" = 'Open') as open,
      fp."end_date" < ${today(ctx)}::date as ended
    from "financial_period" fp where not fp."is_deleted" and fp."start_date" <= ${monthEnd(monthOf(today(ctx)))}::date order by fp."name" desc limit 36`);
  return found.map((r) => ({
    period: r.name, label: monthLabel(r.name), status: r.status, version: Number(r.version ?? 0), ended: r.ended, openItems: Number(r.open),
    revenue: seeRev && r.status === 'Closed' && r.revenue != null ? Number(r.revenue) : null,
    cost: seeCost && r.status === 'Closed' && r.cost != null ? Number(r.cost) : null,
    margin: seeRev && seeCost && r.status === 'Closed' && r.margin != null ? Number(r.margin) : null,
  }));
}
