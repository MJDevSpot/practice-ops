# The monthly close at Example Co

This is the definition Practice Ops implements in `src/domain/close.ts`. Change the two together.

## What a close is

The month-end close is the work done after a calendar month ends to finalize that month's books: record everything
that happened, put revenue and cost in the right month, prove cash against the bank, review the result, and lock the
period so the numbers cannot move afterwards. Published checklists differ in detail but agree on the sequence:
**record, reconcile, adjust, review, lock** (see Sources).

Three ideas carry most of the weight:

- **Cutoff.** A transaction belongs to the month the work happened, not the month someone typed it in.
- **Accrual.** Revenue counts when it is earned and cost when it is incurred, whether or not cash has moved.
  Practice Ops reports earned revenue on the contract schedule; a payment arriving never creates revenue.
- **Lock.** A closed month is frozen. A correction is either posted in the open month and marked as a prior-period
  adjustment, or the month is deliberately reopened, corrected and closed again. A past month is never left open.

## What Example Co closes, and what it does not

Example Co is a services firm whose only books are Mercury (the bank record) and Practice Ops (earned revenue, time, cost and
margin by project). Practice Ops keeps no general ledger of its own (the ledger of record is Mercury Books, described below), so the generic checklist is cut down to what exists here.

| Generic close step | At Example Co |
| --- | --- |
| Post all activity through cutoff | Time, expenses and deliveries are in and approved (step 1) |
| Record revenue, accrue unbilled, release deferred | Each active contract has earned what its schedule says (step 2) |
| Payroll and cost accruals | Every hour and expense carries a cost at the internal rate (step 3) |
| Reconcile cash; review receivables | Invoices are out from Mercury and the bank agrees (step 4) |
| Review variances | Margin by project is looked at and explained (step 5) |
| Package and lock | Snapshot stored, period locked (step 6) |
| Fixed assets, depreciation, inventory, sales tax, intercompany | Not applicable: nothing in Practice Ops holds them |

Money that belongs to no contract or project expense (tax, payroll, owner draws, subscriptions, transfers) is given a
named reason on the Bank page, so every transaction is accounted for without Practice Ops keeping a ledger. Practice Ops does not replace an accountant's year-end work.

## The six steps

The system runs the checks. Each finding is one of three kinds:

- a **check** passes on its own once the data is fixed and cannot be answered away;
- a **question** is put to the person who knows the answer, with the answers offered as buttons;
- an **attestation** is a person confirming something the system cannot see yet.

| # | Step | The system checks or asks | Asked of |
| --- | --- | --- | --- |
| 1 | Cutoff | No unapproved time or expenses. No timer still running from the month. For each person, weekdays with nothing logged: "is that right?" | The person whose time it is |
| 2 | Revenue | An active contract that earned nothing. A contract past its end date and still active (month-to-month engagements need extending). An "as delivered" line with nothing delivered. A project over its included monthly hours: approved and billed, or absorbed? | The project manager |
| 3 | Cost | Time with no cost rate. Days over the long-day limit. Expenses with no receipt link | The person, or the closer |
| 4 | Cash and billing | "Have all invoices for the month gone out from Mercury?" "Is the month reconciled and closed in Mercury Books?" Once Mercury is synced: every payment received on a bank account is matched to a contract or given a reason, and the sync is newer than the month end | The closer |
| 5 | Review | A project that lost money, earned revenue with no cost against it, or moved 20 points of margin against the last closed month. Needs a written explanation | The closer |
| 6 | Lock | A person closes the month | The closer |

"The closer" is the first active user holding the **Close periods** permission.

## Rules

1. A month can be closed only after it has ended, only in order (earlier months with activity first), and only when
   no item is open. An item is resolved by fixing the data, answering it, or waiving it with a reason.
2. Closing, reopening and waiving are human decisions. An agent can run the checks, put each question to the person
   and record their answer. It cannot answer for them, and it cannot close a month without the person confirming.
3. An answered item reopens if the facts behind it change. Attestations are asked again after a reopen.
4. Closing stores a snapshot per project (revenue, labor cost, expense cost, margin, hours), marks the month's time
   and expenses Locked and its revenue Recognized, and records a checksum. The database refuses edits to locked
   records and to snapshots even if application code is wrong.
5. Reopening needs a reason, keeps the earlier snapshot, and the next close is version 2.
6. Every step is in the audit log with who, when, and through which door.

## How the system reaches people

- **Home** shows "The close needs you" with each open question and its answer buttons, the moment a month ends.
- **Financials** shows the whole checklist by step, who each item is waiting on, and the Close button once all is resolved.
- **An agent** connected to the MCP server uses the `run-the-close` prompt: it asks each open question in conversation
  and records the reply (`get_close_status`, `list_my_close_questions`, `answer_close_question`, `close_period`).
- Checks re-run on their own whenever Home or Financials is opened, at most every 20 minutes per month.

Not built yet: email or Slack reminders to people who have not opened the app. That needs a sending service, which is
planned with the CRM work.

## The bank and Mercury Books

Mercury Books is Example Co's ledger of record. It is cash basis, categorizes every transaction into its chart of accounts,
reconciles each month, and has its own close date. Practice Ops does not repeat that work. It keeps a read-only copy of
Mercury (`src/integrations/mercury.ts`, `src/domain/bank.ts`) for the one thing Books cannot know: which contract a
client payment was collected for. So the close asks one confirmation, that the month is reconciled and closed in
Mercury Books, and checks that every payment received on a bank account is matched to a contract or given a reason.
Spending can still be given a reason on the Bank page, but nothing requires it.

The two report revenue differently on purpose: Mercury Books shows cash received, Practice Ops shows revenue earned on
the contract schedule. The gap between them is unbilled or unpaid work.

The Mercury client can list accounts, credit accounts, transactions, invoices, invoice customers and the payments on an
invoice, and nothing else; a test fails the build if it gains any other verb, host or path.

Invoices sent from Mercury's invoicing are mirrored on each sync (`src/domain/invoices.ts`). A person maps each Mercury
customer to an account once; after that an invoice links to a contract on its own only when that account has exactly one
contract in force on the invoice date, and otherwise waits for a person. A payment received that equals an open (or just
paid) invoice, or the invoice less the card fee (2.9% + $0.30, within a cent), within 45 days of the invoice date is
offered as a match to that invoice's contract, with the reason in words; two fitting invoices offer nothing. A person
confirms every match. A match made from an invoice keeps the invoice and the fee withheld, so collected is reported gross
with fees beside it. Once invoices are synced, the close checks that every contract earning revenue in the month has an
invoice dated that month or the month before (instead of asking), and asks about invoices more than 30 days overdue.
Not built: Stripe payout breakdown (one deposit covering several invoices).

## Timing

Aim to close by the fifth business day of the following month. Do not hold a close for one missing answer that will
not change the result; waive it with the reason and correct it next month if needed.

## Sources

- [Month-end close checklist: reconcile, adjust, review, lock](https://beancount.io/blog/2026/11/08/month-end-close-checklist-bank-reconciliation-accruals-lock-guide), opened November 13, 2026
- [Cube: month-end close process](https://cubesoftware.com/blog/month-end-close-process-checklist)
- [Glitter: month-end close checklist](https://www.glitter.io/blog/process-documentation/month-end-close-checklist)
- Professional-services practice on unbilled work and deferred revenue: [Monograph](https://monograph.com/blog/month-end-close-checklist-ae-firms), [BigTime](https://www.bigtime.net/psa-software/faq/how-to-reduce-month-end-close-delays/)

These are practitioner and vendor guides, not accounting standards. The revenue rules follow the contract terms; have
an accountant confirm the treatment before relying on these numbers for tax or lending.
