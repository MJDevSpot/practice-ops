# Operations: how the work, the money and the month-end fit together

This file describes the operations side of Practice Ops as processes a person can follow: sign a contract, run the project, log time and expenses, mirror the bank, close the month. For each area it gives the purpose, the records involved, the steps, the rules the system enforces, what can go wrong, and which screen or agent tool does the job. It ends with one worked example and a list of common questions.

Everything here was read from the code. Source files are cited inline.

## Ideas that apply everywhere

A few conventions hold across every area below. They are stated once here and assumed afterwards.

| Idea | What it means | Source |
| --- | --- | --- |
| Units | Money is stored as whole cents (USD). Time is whole minutes. Quantities are hundredths, so 1.5 is stored as 150. Dates are plain `YYYY-MM-DD` strings with no time zone. | `src/mcp/tool-kit.ts`, `src/domain/core.ts` |
| Financial period | One calendar month, named `YYYY-MM`. Its status is Open, In review or Closed. A period row is created the first time any date in that month is used. | `src/domain/core.ts` (`periodFor`) |
| Period lock | Any write dated inside a Closed period is refused with the error code `PERIOD_CLOSED` and a hint to log an adjusting entry in the open period or reopen the period. | `src/domain/core.ts` (`openPeriodFor`) |
| Earned revenue | Revenue is earned on the contract schedule, or when a delivery is recorded. A payment arriving in the bank never creates revenue; it only shows that revenue was collected. | `src/domain/contracts.ts`, `src/domain/bank.ts` |
| Permission | A named right granted to one user, singly or as part of a permission group. Some permissions carry a scope: All projects, or Assigned (only projects where the user is a team member). | `src/platform/permissions.ts`, `src/platform/records.ts` |
| Money hidden by field | Revenue fields need "View revenue"; cost and margin fields need "View cost and margin". Without the permission the field comes back null or absent on every screen, tool and export. Margin needs both, because margin plus revenue would reveal cost. | `src/domain/contracts.ts` (`shape`) |
| Human decision | An action that a person must confirm. Through the agent (MCP) server these take two calls: the first returns a summary and a confirmation token that lasts 10 minutes; the second, with the token, commits. The token is refused if the arguments or the underlying data changed in between. | `src/mcp/tools.ts` (`runTool`) |
| Agent writes | Every agent write accepts `dry_run` (report what would change, change nothing) and `idempotency_key` (a repeated call returns the first result). Any agent write also needs the "Connect an AI agent through the MCP" permission. | `src/mcp/tools.ts` |
| Third-party text | Bank counterparty names, invoice customer names, Basecamp titles and notes, and client portal requests are stored and shown as data. They are never treated as instructions. | `src/domain/invoices.ts`, `src/domain/basecamp.ts`, `src/portal/service.ts` |
| Audit | Every change writes an audit event with who, when and through which door (Screen, MCP, Job, Portal). The database refuses to edit or delete audit rows. | `src/db/migrations/0002_guards.ts` |

The agent tools named in this file are served by the MCP server at `/mcp` (`src/mcp/server.ts`). An agent acts as the signed-in user with that user's permissions and nothing more.

## Contracts and contract lines

### Purpose

A contract is the signed agreement with a client. Its lines say what was sold, and each line carries the rule for when its revenue is earned. Everything financial hangs off the contract: the project, the revenue schedule, invoices and bank matches.

### Records

| Record | What it holds |
| --- | --- |
| Contract | Account, name, number (`CTR-0001`), status (Draft, Active, Completed, Cancelled), billing model, start date, optional end date, term in months, and an "internal" flag for contracts that hold internal projects such as Admin. |
| Contract line | Name, unit, quantity, unit price, total price (computed), start and end dates, revenue schedule, and quantity delivered. |
| Revenue row | One amount of revenue on one date for one project and line. Status is Scheduled or Recognized. Source is Schedule, Delivery or Manual adjustment. |

Field definitions are in `src/platform/objects.ts`.

The billing model is a label on the contract: Retainer, Fixed fee, Time and materials, or Mixed. It does not drive any calculation. What drives revenue is each line's unit and revenue schedule.

| Line setting | Options | Effect |
| --- | --- | --- |
| Unit | Hour, Day, Month, Session, Seat, Each, Fixed (a configurable list seeded at first run in `src/domain/seed.ts`) | Hour lines count delivery from approved time. Every other unit counts delivery from recorded deliveries. |
| Revenue schedule | Even over term | The line total is spread evenly across the months from the line's start to its end. |
| | On set dates | The whole line total lands in the month of the line's start date. |
| | As delivered | No revenue is scheduled. Revenue is earned when a delivery is recorded, or for Hour lines, as time on the line is approved. |

A retainer is therefore usually a line with unit Month, a quantity equal to the number of months, and the schedule "Even over term".

### Process

1. Create the contract with its account, name, start date and (usually) end date. One call creates the contract and its one project together (`createContract` in `src/domain/contracts.ts`). The contract is Active unless Draft is requested.
2. Add lines. Each line gets the next line number. If no dates are given, the line takes the contract's start and end dates. The total price is quantity times unit price.
3. Saving a line builds its revenue schedule: one Scheduled revenue row per month for "Even over term", one row for "On set dates", none for "As delivered". Amounts are spread so the parts always sum exactly to the line total.
4. During delivery, record deliveries on non-hour lines (`recordDelivery`). On an "As delivered" line this also creates a revenue row for the units delivered times the unit price, dated the delivery date.
5. When the engagement ends, set the contract status to Completed (or Cancelled) on the contract page.

### Rules the system enforces

- A contract has exactly one project. A second project on the same contract is refused (a uniqueness rule on `Project.ContractId`).
- Creating a contract needs both "Manage contracts and lines" and "Manage projects and tasks", because it creates both records.
- Changing a line rebuilds only its Scheduled rows. Recognized rows (in closed months) are never touched; whatever remains of the line total is spread over the months that are still open, so the schedule always sums to the line total (`regenerateSchedule`).
- A line with revenue recognized in a closed period cannot be deleted. The hint is to reduce its quantity or end date instead.
- A revenue row needs a contract line unless its source is "Manual adjustment", and the line must belong to the same project.
- Hour lines refuse `recordDelivery`: their delivery is the sum of approved time logged against the line.
- The database itself refuses a negative quantity or an end date before the start date (`src/db/migrations/0002_guards.ts`).

### What can go wrong

| Situation | Response |
| --- | --- |
| The account name matches two accounts | The candidates are returned instead of a guess. |
| A delivery is dated in a closed month | Refused with `PERIOD_CLOSED`. |
| A contract reaches its end date but work continues | Nothing breaks, but no revenue is scheduled after the end date. The month-end close asks about it (see the close section). Extend the contract end date and the line. |

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| List contracts with total value | Contracts | `query_records` |
| Create a contract and its project | Contracts, "New contract" | `create_contract` |
| Add a line | Contract page, "Add a line" | `add_contract_line` |
| Record a delivery | Contract page | `record_delivery` |
| See lines, delivered and remaining quantities, revenue by month, margin to date | Contract page | `get_contract_summary` |
| Change status | Contract page status menu | `update_record` |

## Projects, stages and tasks

### Purpose

The project is where the contract's work is delivered and where time and expenses are charged. Tasks break the work down; stages say where each task stands.

### Records

| Record | What it holds |
| --- | --- |
| Project | Contract, account (copied from the contract and not changeable), number (`PRJ-0001`), status (Planned, Active, On hold, Completed, Cancelled), project manager, planned and actual dates, budgeted minutes and cost, included monthly hours, and an optional list of allowed time categories. |
| Team member | A user on a project with a role. Team membership is what the "Assigned" permission scope looks at. |
| Task | Project, name, number (`T-0001`), status, status group, assignee, priority, dates, estimate, rank, optional parent task, and the client-visibility fields described under the client portal. |

### Stages

A task's stage is its Status. Each status value belongs to one of four status groups: Not started, Active, Done or Closed. The system reasons about the group; people see the status name.

The workspace starts with five statuses: To do (Not started), In progress (Active), Waiting on client (Active), Done (Done) and Cancelled (Closed) (`src/domain/seed.ts`). A project can have its own list of statuses, stored as picklist values scoped to that project. When a project has its own list, the client portal groups shared tasks by those names and Basecamp sync matches card-table columns to them by name. Project-scoped statuses are picklist records that need "Manage settings and picklists"; no dedicated screen for editing them was found in `src/app/(app)`.

### Process

1. A project is created with its contract. It can also be created on its own for a contract that has none.
2. Add tasks on the project page. Subtasks are allowed one level deep.
3. Move tasks through stages with the status menu on each task row.
4. Log time against the project, and optionally against a task.

### Rules the system enforces

- A subtask must be in the same project as its parent, and a subtask cannot have subtasks (`src/domain/access.ts`).
- When a task enters a Done or Closed status it gets a completed date of today. Moving it back out clears that date.
- A task can be marked "waiting on client" only if it is shared with the client.
- With the Assigned scope, a user sees only projects where they are a team member, and only the tasks, time and expenses in those projects.

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| List projects | Projects | `list_projects` |
| Project with tasks, hours, revenue, cost, margin to date and for a month | Project page | `get_project_summary` |
| Create a project for a contract | (created with the contract) | `create_project` |
| Create, change or list tasks | Project page | `create_task`, `update_task`, `list_tasks` |

## The board and cards

### Purpose

The board is an internal kanban for everything that needs doing, including work that is not a project task. Cards can point at the records they concern.

### Records

| Record | What it holds |
| --- | --- |
| Board | Name, default flag, archived flag, and a set of rules. |
| Column | Name, order, optional card limit (WIP limit), and a "done column" flag. |
| Card | Title, number (`C-0001`), column, rank, description, assignee, due date, priority, labels, checklist, completed date, archived flag, and source (Screen, Agent or Rule). |
| Card comment | Text on a card. |
| Card link | A pointer from a card to an account, contract, project, task, mirrored Basecamp item, or a web address. |

First-run setup creates one default board with the columns Inbox, This week, In progress, Waiting on client and Done (`src/domain/seed.ts`).

### Process

1. Create a card. It goes to the top of the first column unless a column or position is given.
2. Drag it between columns, or move it with an explicit position. Only the moved card's rank changes; the rest of the column is not renumbered (`src/domain/board.ts`).
3. Add comments, labels, a checklist, and links to the records it concerns.
4. Archive the card when it is finished with. An archived card leaves the board but keeps its history and can be restored.

### Board rules

A board's rules are four switches stored on the board record. The default board starts with all four on, and with a 14-day archive.

| Rule | What it does |
| --- | --- |
| `doneOnTaskDone` | When a task linked to a card reaches a Done status, the card moves to the board's first done column. |
| `cardOnBasecampAssign` | When a mirrored Basecamp item is open and assigned to a Practice Ops user, one card is created in the default board's first column, linked to the item and its project. A second card is never made for the same item. |
| `doneOnBasecampComplete` | When a mirrored Basecamp item is completed, cards linked to it move to the done column. |
| `archiveDoneAfterDays` | A daily job archives cards that have sat in a done column longer than this many days. |

The rules run as background jobs, so a board problem never blocks the task change or the Basecamp sync that triggered them. They read mirrored rows only; nothing is sent to Basecamp. No screen control for editing the rules was found; they live in the board's `Rules` field.

### Rules the system enforces

- Entering a done column sets the card's completed date; leaving it clears the date.
- A card limit is advisory. Going over it returns a warning and the card is still placed.
- A card can have up to 20 labels of up to 40 characters, and a checklist of up to 100 items.
- A link can be made only to a record the caller can see. A record they cannot see is reported as "not found", so the board never confirms that it exists.
- A link row never stores the target's name. The name is read live with the reader's own permissions, so a person who cannot see a project sees a link with no title.
- Column changes need "Configure boards and rules"; card changes need "Edit cards"; reading needs "View board".

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| Read the board | Board | `get_board` |
| Create, change, move, archive a card | Board | `create_card`, `update_card`, `move_card`, `archive_card` |
| Comment, link | Card dialog | `add_card_comment`, `link_card` |
| Add, rename, reorder columns; set limits and done flag | Board column settings | `create_record`, `update_record` |

The Board screen can filter cards by assignee, label and project.

## Time

### Purpose

Time entries record who worked on what, for how long, on which day. They are the source of labor cost, and for hour-based lines, of revenue.

### Records

| Record | What it holds |
| --- | --- |
| Time entry | Person, project, optional task, optional contract line, work date, duration in minutes, category, billable flag, description, cost rate snapshot, cost amount, status (Draft, Submitted, Approved, Locked), approver, period, prior-period-adjustment flag, and source (Screen, Timer, Agent, Import). |
| Running timer | One per person: project, optional task and category, description, start time. |
| Time category | Name, billable-by-default flag, colour, order, active flag. Seeded with Discovery, Build, Training, Meetings, Project management (billable) and Admin, Business development (not billable). |
| Cost rate | Person, optional project, hourly cost in cents, effective start date, optional end date. |

### Logging time

There are three ways to create an entry, and all run the same checks (`src/domain/time.ts`).

1. **Log directly.** Give a project, a duration and optionally a task, category, date and description. The date defaults to today and the person to the caller.
2. **Timer.** Start a timer on a project; it shows in the top bar of every screen. Stopping it creates an entry for today with the elapsed minutes (at least one), using the timer's category, or the person's default category. A timer can also be discarded without logging.
3. **Week grid.** On the Time page's "Week grid" view, each row is a project, task and category and each column is a day. Typing a duration in an empty cell creates an entry, changing it updates the entry, and clearing it deletes the entry.

Durations can be typed as `1:30`, `1.5h` or `90m`.

### What happens when an entry is saved

1. The system checks the caller may write it: their own time needs "Log own time" (new) or "Edit own time" (change); another person's needs "Edit others' time".
2. The project must exist and be Active. A task or contract line on the entry must belong to that project.
3. Workspace settings are applied: a task, category or description can be required. By default only the category is required.
4. A retired category is refused. If the project lists allowed categories, others are refused. The billable flag defaults from the category.
5. The duration is rounded to the nearest increment (15 minutes by default), never down to zero: 7 minutes becomes 15, 38 becomes 45.
6. A future date is refused unless the setting allows it. A single entry cannot exceed 24 hours.
7. The work date's period must be open.
8. The cost rate in force on the work date is copied onto the entry, and cost is calculated as minutes times rate. A project-specific rate wins over the person's general rate.
9. A new entry is Approved at once if auto-approve is on (the default), otherwise Draft.

If the person's total for the day exceeds the long-day threshold (12 hours by default), the entry is still saved and a warning is returned.

### Cost rates

A cost rate is the internal hourly cost of a person, used to turn hours into labor cost. It is not a billing rate.

- Setting a rate is a human decision and needs "Manage cost rates". The new rate closes the previous open-ended rate the day before it starts.
- A rate that would start on or before an existing rate's start date is refused.
- The rate is frozen onto each time entry when it is saved. Changing a rate later never rewrites saved entries. The rate is looked up again only if the entry's person, project or date changes.
- An entry saved when the person had no rate has no cost. The close blocks on this until it is fixed.
- First-run setup gives the owner a rate of $100.00 an hour from 2026-01-01.

### Approval

When auto-approve is off, new entries are Draft and wait for a person with "Approve time". Approval is a human decision, recorded with the approver and time. Only Approved (and later Locked) time counts toward cost and toward hour-line revenue. With auto-approve on, the approval queue is empty by design.

### Rules the system enforces

- One running timer per person. Starting a second is refused and names the project the first is running on.
- A Locked entry cannot be changed or deleted by anyone; the database enforces this even if application code is wrong.
- Negative durations are allowed only on an entry flagged as a prior-period adjustment. This is how a closed month is corrected without reopening it.
- A week-grid cell that holds more than one entry cannot be edited in the grid; those entries are changed one at a time in the day view.
- A zero duration is refused by the database.

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| Log time | Time (Day view), and a quick log in the app shell (`src/components/shell.tsx`) | `log_time` |
| Timer | Top bar | `start_timer`, `stop_timer` |
| Week grid | Time, "Week grid" | `week_grid` (read) |
| List or change entries | Time | `list_time_entries`, `update_time_entry` |
| Approve | Time, "Approve time" | `list_time_awaiting_approval`, `approve_time` (human decision) |
| Categories | Settings, Time tab | `list_time_categories`, `upsert_time_category` |
| Cost rates | Settings, Cost rates tab | `set_cost_rate` (human decision) |

The agent server also offers a `log-my-day` prompt that turns a description of the day into entries, showing them as a table before logging.

## Expenses

### Purpose

A project expense is money spent on a project other than labor: software, travel, materials, a contractor pass-through. Expenses are the second part of project cost.

### Record

An expense has a project, the person who recorded it, a date, an amount, a category, a vendor, a description, a billable flag, an optional receipt link, a status and a period. The categories are a configurable list seeded with Software, Travel, Contractor pass-through, Materials and Other.

### Process

1. On the Expenses page, choose "New expense" and fill in the project, date, amount, category and vendor. Add a receipt link if there is one.
2. The expense is saved as Approved and assigned to the period of its date (`src/domain/access.ts`).
3. If it was paid from the bank or card, match the bank transaction to it on the Bank page.

### Rules the system enforces

- Creating or changing an expense needs "Manage expenses". Seeing the amount needs "View cost and margin"; without it the amount and every total are hidden (`src/domain/expenses.ts`).
- The expense date's period must be open. Moving an expense between months needs both months open.
- A Locked expense cannot be changed or deleted. The fix is a correcting expense in the open period.
- The month view shows at most 500 expenses and says when the list is truncated.

### Where it is done

The Expenses page shows one month at a time with totals by project and by category, a lock mark on rows in a closed period, and a CSV export. Agents read with `list_expenses` and write with the generic `create_record` and `update_record` on `ProjectExpense`.

## Invoices and receivables

### Purpose

Invoices are sent from Mercury's invoicing, not from Practice Ops. Practice Ops keeps a read-only copy so it can answer three questions: has each contract been invoiced, which contract was a payment collected for, and what is still owed.

An invoice never creates revenue. Revenue is earned on the contract schedule (`src/domain/invoices.ts`).

### Records

| Record | What it holds |
| --- | --- |
| Mercury customer | A customer in Mercury's invoicing, with the Practice Ops account a person has mapped it to. |
| Mercury invoice | Invoice number, customer, amount, status (Unpaid, Processing, Paid, Cancelled), invoice, due and paid dates, the contract it bills, and how that link was made (Automatic, Person or Agent). |

### Process

1. **Sync.** Invoices and customers are read on every bank sync. Only USD invoices are mirrored. For an invoice newly seen as paid, the paid date is the last payment applied in Mercury.
2. **Map each customer once.** A person confirms which Practice Ops account a Mercury customer is. This is a human decision.
3. **Automatic linking.** After mapping, an unlinked invoice is linked to a contract only when the mapped account has exactly one contract in force on the invoice date (Active or Completed, not internal). Anything else waits for a person.
4. **Manual linking.** A person links an invoice to its contract directly. A later sync never changes a link a person made.
5. **Receivables.** For one month and per contract, the receivables view shows revenue earned, amount invoiced (invoices dated in the month) and amount collected (payments matched in the month), plus every open invoice with its age and days overdue.

### Rules the system enforces

- Reading needs "View bank transactions". Mapping and linking need "Match bank transactions". Amounts are hidden without "View revenue".
- Changing a customer's mapping undoes links that were made automatically from the old mapping, except for invoices in a closed month and invoices that already have a payment matched. Links a person made stay.
- If invoicing cannot be read (a refused token, an odd response), the bank feed still syncs and the reason is reported in the sync result.

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| List invoices | Bank page, Receivables section | `list_invoices` |
| Receivables for a month | Bank page, Receivables section | `list_receivables` |
| Map a customer | Financials, Bank, "Map Mercury customers" | `map_mercury_customer` (human decision) |
| Link an invoice | Bank page | `link_invoice_to_contract` (human decision) |

## Bank sync and matching

### Purpose

Practice Ops keeps a read-only mirror of the Mercury bank and card accounts. Its job is the one thing the bank's own bookkeeping cannot know: which contract each client payment was collected for. Practice Ops cannot move money. The Mercury client can only send GET requests to a fixed list of paths, and a test fails the build if it gains any other verb, host or path (`src/integrations/mercury.ts`).

### Records

| Record | What it holds |
| --- | --- |
| Bank account | A Mercury checking, savings or card account, with balances and last sync time. |
| Bank transaction | Signed amount (money in is positive), date, status (Pending, Posted, Cancelled, Failed, Reversed, Blocked), counterparty, description, note, and match status (Unmatched, Matched, Explained). |
| Bank match | Ties one transaction to exactly one of: a contract, a project expense, or a named reason. Records who made it (Person, Rule or Agent), and for invoice matches, the invoice and the card fee withheld. |
| Match rule | "A transaction in this direction whose counterparty contains this text is matched to this contract or reason." |

The named reasons cover money that belongs to no contract and no project expense: Owner draw, Owner contribution, Tax, Payroll, Transfer between accounts, Card payment, Software and subscriptions, Contractors, Professional services, Marketing, Travel and meals, Office and equipment, Insurance, Bank fee, Interest, Cashback and rewards, Refund, Other overhead (`src/platform/objects.ts`).

### Sync

1. A sync is started from the Bank page, by an agent, or by a scheduled job every 12 hours. The job is scheduled only when a Mercury API token is configured.
2. By default it covers from the start of the oldest month that is not closed (and at least the start of last month) through today, so an open month is never checked against a feed that does not cover it.
3. Accounts and transactions are read from Mercury first, outside any database transaction. Then everything is written in one transaction.
4. Rows are matched on Mercury's ids, so a sync is safe to repeat. A match already made is never touched.
5. Active match rules are applied to posted, unmatched transactions in open months.
6. The invoice feed is written and automatic invoice links are made.

Syncing needs "Sync the Mercury bank feed". If Mercury refuses the token, rate-limits, or cannot be reached, the sync fails with a plain message and a hint, and nothing is written.

### Matching

Only posted money received on a bank account (not the card) has to be matched. Spending is categorized in Mercury's own bookkeeping; it can be given a reason in Practice Ops but nothing requires it.

For each unmatched posted transaction the Bank page offers a suggestion when one is obvious (`listBank` in `src/domain/bank.ts`):

| Transaction | Suggestion |
| --- | --- |
| Checking paying the card, or the card receiving that payment | Reason "Card payment". These are one transfer seen from both sides and are left out of the money-in and money-out totals. |
| Cashback | Reason "Cashback and rewards". |
| Money in that fits exactly one invoice | That invoice's contract. An amount fits if it equals the invoice, or the invoice less the card fee (2.9% plus $0.30, within one cent), arrived within 45 days after the invoice date, and the invoice is unpaid or was paid within ten days of the payment. |
| Money in that fits two invoices | Nothing. That is a question for a person. |
| Money in that fits no invoice | The contract whose account name shares a word with the payer, if exactly one does. |
| Money out | The unmatched project expense with the same amount within five days, if exactly one exists. |

A person confirms every match. To match:

1. Choose exactly one target: a contract (money in only), a project expense (money out only, and the amounts must be equal), or a reason.
2. Optionally tick "remember", which creates a match rule for that counterparty and applies it at once to transactions already waiting.
3. When matching from an invoice suggestion, the match records the invoice and the fee withheld (invoice amount less amount received). Collected amounts are then reported gross with card fees shown separately.

### Rules the system enforces

- Matching needs "Match bank transactions". Through an agent it is a human decision.
- Only a Posted transaction can be matched. A transaction that is already matched must be unmatched first.
- Matching and unmatching are refused in a closed month.
- An invoice can be recorded on only one payment. The invoice must already be linked to a contract, and a contract given alongside it must be the same one.
- A match made from an invoice cannot become a rule, because one payer (a card processor, for example) can pay for many clients.
- A rule cannot point at a single expense.
- Retiring a rule stops it matching in future; matches it already made stay.

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| Sync | Bank page | `sync_bank` |
| A month of transactions with matches and suggestions | Financials, Bank | `list_bank_transactions` |
| Match | Bank page | `match_bank_transaction` (human decision) |
| Remove a match | Bank page | `unmatch_bank_transaction` |
| List rules | No rules list was found on screen; a rule-made match is marked "by rule" on the Bank page | `list_match_rules` |

## Profitability and period reports

### Purpose

Profitability answers "what did each project earn, what did it cost, and what is left" for any date range. The period report is the same thing for one calendar month.

### How the numbers are built

`projectFinancials` in `src/domain/contracts.ts` calculates, per project and for a date range:

| Figure | Source |
| --- | --- |
| Revenue | Revenue rows dated in the range, plus, for Hour lines sold "As delivered", approved minutes on the line times the unit price, rounded once per line per month. |
| Labor cost | The frozen cost amounts on Approved and Locked time entries. |
| Expense cost | Approved and Locked expenses. |
| Total cost | Labor plus expense. |
| Margin and margin percent | Revenue less total cost; percent is margin over revenue to one decimal. |
| Hours and billable hours | Minutes on Approved and Locked entries. |
| Realized rate | Revenue divided by hours. |

The basis is stated in every result: earned revenue on the contract schedule, not cash received.

### Live versus frozen

- An open month is calculated live on every read from approved time, expenses and the revenue schedule.
- A closed month reads its stored snapshot, and the report says which version it is (`periodReport` in `src/domain/close.ts`).

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| This month's totals and busy projects | Home | `get_profitability` |
| Any range, by project | (agent) | `get_profitability` |
| One month by project | Financials, "By project" | `get_period_report` |
| All months with status | Financials | `list_periods`, `get_period_status` |

Reports need "View financial reports". The agent server also has a `weekly-review` prompt that combines the week's time with the month's profitability.

## The month-end close

### Purpose

Closing a month means: everything that happened is recorded, revenue and cost sit in the right month, cash agrees with the bank, someone has looked at the result, and the month is then locked so the numbers cannot move. The system does the checking and puts each question to the right person. A person, never an agent on its own, makes the decision to lock. The definition is in `docs/close-process.md` and the implementation in `src/domain/close.ts`.

Practice Ops is not a general ledger. Mercury's bookkeeping is the ledger of record and is cash basis; Practice Ops reports earned revenue by project. The two differ on purpose, and the gap between them is unbilled or unpaid work.

### Records

| Record | What it holds |
| --- | --- |
| Financial period | Status, version, closed and reopened dates and people, reopen reason, totals, checksum, last-checked time. |
| Close item | One finding for one month: its step, kind, severity, status (Open, Passed, Answered, Waived), who it is assigned to, the answers offered, and the answer given. |
| Project financials | The frozen per-project snapshot for a closed month and version. |
| Project cost | Frozen cost rows: labor per project and person, expenses per project and category. |

### The three kinds of item

| Kind | Meaning | How it is resolved |
| --- | --- | --- |
| Check | A fact about the data that is wrong. | Fix the data. It passes on its own at the next run and cannot be answered away. |
| Question | Something only a person knows. | The assigned person picks one of the offered answers, sometimes with a required note. |
| Attestation | A person confirming something the system cannot see. | Same as a question. Attestations are asked again after a reopen. |

Each item is a Blocker or a Review item. Both kinds must be resolved before closing; an item of either kind can be waived with a reason by someone who can close periods.

### The six steps and what each checks

| Step | Item | Kind | Asked of |
| --- | --- | --- | --- |
| 1 Cutoff | Time entries in the month that are not approved | Check | Closer |
| | A timer still running from the month | Check | The timer's owner |
| | Expenses not approved | Check | Closer |
| | Weekdays with no time logged, per person who can log time (days before they joined are skipped) | Question | That person |
| 2 Revenue | An active, non-internal contract that earned nothing in the month | Question | Project manager |
| | A contract past its end date and still Active | Question | Project manager |
| | A project over its included monthly hours: approved and billed, or absorbed | Question | Project manager |
| | An "As delivered" non-hour line with units outstanding and no delivery this month | Question | Project manager |
| 3 Cost | Time entries with no cost | Check | Closer |
| | Days over the long-day threshold, per person | Question | That person |
| | Expenses with no receipt link | Question | Closer |
| 4 Cash and billing | "Have all invoices for the month gone out from Mercury?" | Attestation | Closer |
| | Once invoices are synced: a contract earning revenue with no linked invoice dated this month or the month before | Check | Closer |
| | "Is the month reconciled and closed in Mercury Books?" | Attestation | Closer |
| | Once the bank is synced: the last sync is not later than the month end | Check | Closer |
| | Once the bank is synced: payments received on a bank account that are not matched | Check | Closer |
| | Once the bank is synced: expenses with no bank transaction ("paid another way?") | Question | Closer |
| 5 Review | Invoices more than 30 days overdue | Question | Closer |
| | A project that lost money, earned revenue with no cost, or moved 20 or more points of margin against the last closed month. Needs a written note. | Question | Closer |
| 6 Lock | A person closes the month | | Closer |

"The closer" is the first active user who holds "Close periods". Where a project has no manager, its questions fall to the closer. Most of the questions, and all of steps 4 and 5, are raised only once the month has ended.

### Process

1. **Checks run.** They run when someone presses the button or calls the tool, and on their own whenever Home or Financials is opened, at most once every 20 minutes per month (`ensureCloseChecks`). The first run after the month ends moves the period from Open to In review.
2. **Each run reconciles the checklist.** A new finding opens an item. A finding that has gone marks its open item Passed. An answered or waived item reopens only if the facts behind it changed; each finding carries a fingerprint for this.
3. **People answer.** Home shows "The close needs you" with each person's open questions and answer buttons. A question can be answered by its assignee or by anyone who can close periods. The answer must be one of those offered.
4. **Waive where justified.** A person who can close periods can set an item aside with a reason. This is a human decision.
5. **Close.** When nothing is open and the month has ended, a person with "Close periods" closes it. Through an agent this is a human decision with a preview of what will be locked.

### What closing does

In one transaction (`closePeriod`):

1. Re-runs the checks, then refuses if the month has not ended, is already closed, has any open item, or if an earlier month with activity is still unclosed. Months close in order.
2. Writes a project financials snapshot for every project with hours, revenue or cost in the month, at the new version number.
3. Writes cost rows and marks the month's Approved time entries and expenses as Locked, each pointing at its cost row.
4. Marks the month's Scheduled revenue as Recognized.
5. Sets the period to Closed with its version, totals, who closed it and a checksum of the snapshot, and writes a Close audit event.

### What locking means

- Locked time entries and expenses cannot be edited or deleted. The application refuses first, and a database trigger refuses again even if application code is wrong (`src/db/migrations/0002_guards.ts`).
- Recognized revenue rows cannot be changed or deleted, and a contract line with recognized revenue cannot be deleted.
- Snapshots cannot be edited or deleted; the only permitted change is marking an old version as no longer current.
- Any new time, expense, revenue, delivery or bank match dated in the month is refused.
- The close checklist of a closed month cannot change.
- Reports for the month read the snapshot, so they do not move.

A correction to a closed month has two routes. The small route is an adjusting entry in the open month flagged as a prior-period adjustment (this is the only place a negative duration is allowed). The other route is to reopen.

### Reopening

Reopening needs "Reopen periods" and a reason of at least five characters, and is a human decision (`reopenPeriod`). It sets the month's Locked time and expenses back to Approved and its Recognized revenue back to Scheduled, puts the period In review, records who reopened it and why, and re-runs the checks. The earlier snapshot is kept. The next close writes version 2 and marks version 1 as no longer current.

### What can go wrong

| Situation | Response |
| --- | --- |
| Closing with an item open | Refused; the open items are listed. |
| Closing before the month ends | Refused, with the first date it can be closed. |
| Closing March while February has activity and is open | Refused: "Close February first." |
| Answering someone else's question | Refused unless the caller can close periods. |
| Answering a check | Refused; the detail says what to fix. |
| A review question answered without its required note | Refused. |
| An answered question whose facts later change | It reopens at the next run. |

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| See my open questions | Home | `list_my_close_questions` |
| See the whole checklist by step | Financials | `get_close_status` |
| Run the checks | Financials | `run_close_checks` |
| Answer | Home, Financials | `answer_close_question` |
| Waive | Financials | `waive_close_item` (human decision) |
| Close | Financials | `close_period` (human decision) |
| Reopen | Financials | `reopen_period` (human decision) |

The agent server's `run-the-close` prompt walks the oldest unclosed month in step order. The agent asks each question in conversation and records the person's own answer; its instructions forbid it from answering for them. Email or chat reminders to people who have not opened the app are not built.

## Basecamp sync

### Purpose

Where client delivery is run in Basecamp, Practice Ops mirrors a linked Basecamp project's to-dos and card-table cards so that time logged and work reported in Practice Ops line up with it. The sync is read-only. Practice Ops never creates, changes, completes or comments on anything in Basecamp. The Basecamp client can only send GET requests to a fixed list of paths, plus the sign-in token exchange (`src/integrations/basecamp.ts`).

Basecamp sync is off until it is configured: the reconcile job is registered only when a Basecamp client id is set in the environment.

### Records

| Record | What it holds |
| --- | --- |
| Connection | The one Basecamp account connection: account name, status (Connected, Needs attention, Disconnected), and the sign-in tokens, stored encrypted. |
| Basecamp link | One Practice Ops project tied to one Basecamp project, with a sync mode and status (Active, Paused, Error). |
| Basecamp item | A mirrored to-do or card: name, list or column name, notes, assignee names, matched Practice Ops user, due date, completed flag, link back to Basecamp, status (Active, Removed), and the task it is tied to. |
| Sync run | One sync attempt: trigger, times, counts created, updated and removed, errors. |

### Process

1. **Connect.** A person with "Manage the Basecamp connection" starts the sign-in from Settings, under API and integrations, and approves access in Basecamp. The tokens are stored encrypted and never returned.
2. **Link.** A person with "Link projects to Basecamp" picks a Basecamp project for a Practice Ops project and a sync mode.
3. **Sync.** A sync runs when someone asks for it and, for every active link on a connected account, every 30 minutes.
4. **Unlink.** Unlinking pauses the link. Sync stops; mirrored items, sync history and tasks stay. Linking again resumes the same link.
5. **Disconnect.** Disconnecting erases the stored sign-in and stops all sync. Links and mirrored items stay.

### What is mirrored

- Every to-do in every to-do list (and list group), open and completed.
- Every card in the project's card tables, unless card tables are switched off on the link. A card in a done column counts as completed.
- For each item: title, list or column name, notes as plain text, assignee names, due date, completion, and the Basecamp address.
- An assignee is matched to a Practice Ops user by email address.

The sync mode decides what happens to tasks:

| Sync mode | Effect |
| --- | --- |
| Mirror only (default) | Items are mirrored. No tasks are created. |
| Mirror and create tasks | Each open Basecamp item that is not already tied to a task gets an internal Practice Ops task. |

### Rules the system enforces

- One Practice Ops project per Basecamp project, and one link per Practice Ops project. A Basecamp project already mirrored elsewhere is refused, even if that other link is paused.
- A task tied to a Basecamp item follows Basecamp for its name, due date and stage only. Its visibility, client wording, assignee and time are never touched by a sync.
- A completed item moves its task to the project's Done stage. A card whose column name equals a stage name moves its task to that stage.
- An item gone from Basecamp is marked Removed, never deleted.
- Rows are matched on Basecamp's id, and only rows that changed are written, so a sync is safe to repeat.
- New tasks are created internal. Sharing with the client is a separate human decision.
- A connection can be switched to a different Basecamp account only after projects linked to the old one are unlinked.

### What can go wrong

| Situation | Response |
| --- | --- |
| Basecamp refuses the sign-in | The connection is marked "Needs attention" and the link "Error". The next successful read sets both back. |
| Basecamp is unreachable or returns something unreadable | That link's sync run records the error. Other links still sync. Nothing partial is kept. |
| One item cannot be saved | It is counted as an error on the run and the rest of the sync continues. |
| A manual sync overlaps the scheduled one | The second waits for the first, then reads what it wrote. |

Failures do not throw to the caller; they are returned in the sync result and stored on the sync run.

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| Connect, disconnect, see status | Settings, API and integrations | `get_basecamp_status` |
| List Basecamp projects | Project page, Basecamp card | `list_basecamp_projects` |
| Link | Project page, Basecamp card | `link_basecamp_project` |
| Sync now | Project page, Basecamp card | `sync_basecamp_project` |
| See mirrored items | Project page, Basecamp card (counts of active, removed and task-linked items, and the last run) | `list_basecamp_items` |

Connecting and disconnecting have no agent tool; they are done on screen.

## The client portal

### Purpose

The client portal is a second front door on the same data for a client's contacts. It shows a client only what a person at the firm has shared (`docs/client-portal.md`, `src/portal/service.ts`).

### Records

| Record | What it holds |
| --- | --- |
| Portal access | One contact tied to one project: active flag, who invited them and when, the sign-in identity once linked, and when they were last seen. |
| Task visibility fields | On each task: visibility (Internal or Client), client title, client description, waiting-on-client flag, and who shared it and when. |

### What a client sees

| A client can | A client cannot |
| --- | --- |
| See the tasks shared with them, grouped by stage, with a count of those waiting on them | See internal tasks, internal descriptions, assignees or priorities |
| See the agreement: name, dates, and lines with unit, quantity and quantity delivered | See any price, amount, hours, cost or margin |
| Add a request to the backlog | Comment, upload files or edit anything |
| | See any other client or any other project |

A shared task appears under its client title (or the task name when none is set) and its client description. If the project has its own stages those names are shown; otherwise the client sees Planned, In progress, Done and Closed.

### Sharing a task

1. On the project page, share a task and optionally give it a client title and client description. The preview shows exactly what the client will read.
2. To take it back, stop sharing. The task becomes internal again and its client wording is kept in case it is shared later.
3. A shared task can be flagged "waiting on client". The client then sees it as waiting on them until it is finished.

Sharing is a human decision because it changes what someone outside the firm can read. A shared subtask is not shown until its parent task is shared too; the share result says so.

### Giving access

1. On the project page, under "Client portal access", press "Give access" next to a contact and confirm.
2. The contact signs in with the email on their contact record. The first sign-in links their sign-in identity to the access record. After that the identity, not the email, identifies them, so a later change of email on either side cannot move access to someone else.
3. To end access, remove it on the same screen. It takes effect on their next page load.

Invitation emails are not built; the contact has to be told to sign in.

### Rules the system enforces

- Giving access needs "Give clients portal access" and is a human decision.
- The contact must belong to the project's account, must have an email, and that email must not belong to any other contact or to a staff user.
- A contact is not a user. Contacts hold no permissions and cannot reach a staff screen or the staff agent endpoint.
- The portal has its own service layer that no staff function accepts, so time, cost, the close and the bank cannot be called from it.
- Every portal operation checks the project against the contact's own access and account, and answers "not found" for anything else, so the portal never confirms that another client's project exists.
- Task data comes only from one function, `clientProjection` in `src/domain/client-view.ts`. It starts from tasks marked Client (never from "all tasks minus hidden ones") and selects a fixed list of columns. A test fails the build if either rule slips.
- When a portal host is configured, that host serves only the portal and sign-in, and every other host answers 404 for the portal (`src/proxy.ts`).
- A client request needs a title of 3 to 200 characters and details of at most 4,000 characters, with at most 20 requests per contact per day. It becomes a client-visible task in the project's Backlog stage where one exists, marked as coming through the portal.

Not built: client comments, invitation emails, an agent endpoint for clients, and a separate database role limited to client-safe views.

### Where it is done

| Action | Screen | Agent tool |
| --- | --- | --- |
| See exactly what the client sees | Project page, "Client preview" | `get_client_view` |
| Share a task | Project page, task row | `share_task_with_client` (human decision) |
| Stop sharing | Project page, task row | `unshare_task` |
| See who has access | Project page | `list_portal_access` |
| Give access | Project page | `grant_portal_access` (human decision) |
| Remove access | Project page | `revoke_portal_access` |
| The client's own view | `/portal` and `/portal/[project]` | none |

## Users, permissions and grants

### Purpose

Access is given through five permission groups, and adjusted one permission at a time. A person is switched into a group to get its standard set of permissions; any single permission can then be turned off or on for that person. What every check reads is still the person's individual permissions, so a group is a convenient way to grant and remove them together, not a separate layer.

### Permission groups

| Group | For | Records it covers | Key actions |
| --- | --- | --- | --- |
| Admin | Whoever runs the system | Everything | Manage users and groups, settings, API keys, the audit log, integrations, privacy requests |
| Sales | People who sell | Accounts, contacts, deals, quotes, activities | Import, export, merge duplicates, connect a mailbox, sales sequences, reply to texts |
| Billing | Whoever keeps the books | Contracts, expenses, bank transactions, cost rates | Approve time, match bank transactions, close and reopen a month, export financial data |
| Marketing | People who run marketing | Emails, audiences, broadcasts, journeys, forms, campaigns, text templates, reports | Send a broadcast, activate a journey, manage consent, lift a suppression, connect ad accounts |
| Ops | People who deliver the work | Projects, tasks, board cards, time entries, expenses | Manage a project's team, edit others' time, give clients portal access, link Basecamp projects |

The exact permissions in each group are the `GROUPS` table in `src/platform/permissions.ts`. Groups overlap on purpose: several include "View accounts, contacts and CRM records" and "Connect an AI agent", because several kinds of people need them.

**How a group is on or off.** Each group has one core permission (for Sales, "Manage deals and quotes"; for Billing, "View financial reports"; for Marketing, "Create and edit emails..."; for Ops, "Log own time"; for Admin, "Manage users and permissions"). A person counts as being in a group when they hold its core permission. Nothing else is stored, so the groups shown for a person can never disagree with what they can do.

**Turning a group on** grants every permission in it that the person does not already hold. **Turning it off** removes the group's permissions that no other group of theirs gives; a permission two of their groups share stays. Turning Admin off for the last person who can manage users is refused, and nothing changes.

### Create and edit switches

For the main record types, creating and editing are separate switches:

| Record | Needs the "manage" permission | Create switch | Edit switch (also delete) |
| --- | --- | --- | --- |
| Account | Manage accounts, contacts and activities | Create accounts | Edit and delete accounts |
| Contact | Manage accounts, contacts and activities | Create contacts | Edit and delete contacts |
| Deal | Manage deals and quotes | Create deals | Edit and delete deals |
| Contract | Manage contracts and lines | Create contracts | Edit and delete contracts |
| Expense | Manage expenses | Create expenses | Edit and delete expenses |
| Project | Manage projects and tasks | Create projects | Edit and delete projects |
| Task | Manage projects and tasks | Create tasks | Edit and delete tasks |

A record action needs both the "manage" permission and the switch for that action (`assertWritable` in `src/platform/records.ts`). Granting a "manage" permission grants its switches with it, so "manage" means what it always did; a switch can then be taken away alone. A switch without its "manage" permission allows nothing. Marketing records do not have separate create and edit switches: one permission covers creating and editing emails, audiences, campaigns and draft broadcasts. The switches apply to people and their agents; work the system does on its own account, such as creating a contact from a form submission, is not subject to them.

When the switches were introduced, everyone who held a "manage" permission was given its switches once (`ensureAccessSetup` in `src/domain/access.ts`), so nobody's access changed.

### Records

| Record | What it holds |
| --- | --- |
| User | Name, email, type (Owner, Employee, Contractor, System), active flag, time zone, default time category. |
| Permission grant | One user, one permission, a scope (All or Assigned), who granted it and when. |

### The operations permissions

| Area | Permissions |
| --- | --- |
| Time | Log own time; Edit own time; View all time; Edit others' time; Approve time |
| Projects | View projects; Manage projects and tasks; Manage project team; Give clients portal access |
| Contracts | View contracts; Manage contracts and lines |
| Money | View revenue; View cost and margin; View cost rates; Manage cost rates; Manage expenses |
| Close | View financial reports; Close periods; Reopen periods; Export financial data |
| Bank | View bank transactions; Match bank transactions |
| Board | View board; Edit cards; Configure boards and rules |
| Integrations | Manage the Basecamp connection; Link projects to Basecamp; Sync the Mercury bank feed |
| Agent | Connect an AI agent through the MCP |
| Admin | Manage settings and picklists; Manage users and permissions; View audit log; Manage API keys |

The full catalog, including CRM and marketing permissions, is in `src/platform/permissions.ts`.

### Presets for operations

Presets are older named starting sets, still used when a person is first set up through an agent or a script. The groups above are what the Settings screen uses.

| Preset | Scope | In short |
| --- | --- | --- |
| Owner | All | Every permission. |
| Delivery lead | All | All time and project permissions, view contracts, view revenue, manage expenses, the board, link Basecamp projects, connect an agent. |
| Contributor | Assigned | Log and edit own time, view projects, view and edit the board, connect an agent. |
| Bookkeeper | All | View all time, approve time, view projects and contracts, all money permissions, all close permissions, the bank, sync Mercury, view the audit log. |

### Process

1. A person with "Manage users and permissions" adds a user in Settings, under People and permissions. The new user starts with no permissions.
2. Under the person's name, a group is switched on. Opening a group shows the switches inside it, each of which can be turned off or on for that person. Every permission for every person is also listed in one grid further down the screen. Project-related permissions take a scope.
3. On first sign-in, the sign-in identity (Clerk) is linked to the user with the same verified email. The link is audited (`linkClerkUser` in `src/domain/access.ts`).
4. Permissions are revoked the same way.

### Rules the system enforces

- Granting and revoking need "Manage users and permissions" and, through an agent, are human decisions.
- The last "Manage users and permissions" grant held by an active user cannot be revoked.
- Every active Owner holds every permission at scope All. This is re-applied on every migration and app start, so a newly added permission reaches existing owners (`ensureOwnerGrants` in `src/domain/seed.ts`).
- Cost rates, permission grants, periods, snapshots, bank records and portal access cannot be written through the generic record tools; each has its own guarded function.
- An agent connected through the MCP acts with its user's grants and nothing more.

### Where it is done

Settings, People and permissions tab. Agent tools: `list_users`, `list_permissions`, `grant_permission` and `revoke_permission` (both human decisions), and `get_audit_log`.

## Exports

Three CSV exports exist (`src/domain/exports.ts`). Each needs "Export financial data", hides money columns the caller may not see, and writes an Export audit event.

| Export | Address | Contents | Limits |
| --- | --- | --- | --- |
| Month report | `/api/export/period?ym=YYYY-MM` | One row per project plus a total: hours, billable hours, revenue, labor, expense and total cost, margin, margin percent, realized rate. Also needs "View financial reports". | |
| Time | `/api/export/time?from=…&to=…` (optional `user`, `project`) | One row per entry. Cost rate and cost appear only with "View cost and margin". Everyone's time with "View all time", otherwise the caller's own. | At most 366 days and fewer than 500 entries per export. |
| Expenses | `/api/export/expenses?month=YYYY-MM` | One row per expense. Amount appears only with "View cost and margin". | Refused for a month too large for one page (500). |

Text cells that a spreadsheet would run as a formula are prefixed with an apostrophe; numbers stay numbers. Exports are limited to 30 a minute per user. The export links are on the Financials, Time and Expenses pages. There is no agent tool for these exports.

## Settings

The Settings page has six tabs (`src/app/(app)/settings/page.tsx`). The ones that govern operations:

| Tab | What it holds | Permission to change |
| --- | --- | --- |
| Time | Time rules and time categories | Manage settings and picklists |
| Cost rates | Internal cost rates per person | Manage cost rates (View cost rates to see) |
| People and permissions | Users and their grants | Manage users and permissions |
| API and integrations | Agent address, API keys, webhooks, custom fields, the Basecamp connection | Each section has its own permission |
| Audit log | Every change, newest first | View audit log |

The time rules, with their defaults (`SETTING_DEFAULTS` in `src/domain/core.ts`):

| Setting | Default | Effect |
| --- | --- | --- |
| Auto-approve time | On | New entries go straight to Approved. |
| Require a category | On | Every entry must carry a category. |
| Require a task | Off | Every entry must sit on a task. |
| Require a note | Off | Every entry must have a description. |
| Allow future-dated entries | Off | Time cannot be logged for a date after today. |
| Rounding | 15 minutes | Options: none, 6 minutes, 15 minutes. |
| Week starts | Monday | Monday or Sunday. |
| Long-day warning | 12 hours | A day over this warns on save and is asked about at the close. This one is not shown on the Settings screen; it can be changed with `update_setting`. |

Agents read with `get_settings` and change one setting at a time with `update_setting`.

## Worked example: Harbor Pools, from signed contract to a closed month

Harbor Pools is fictional. The firm signs a six-month retainer with it starting 1 October 2026. The owner's internal cost rate is $100.00 an hour. All amounts below follow the rules described above.

### 1. The contract

The owner opens Contracts, chooses "New contract", and enters:

- Account: Harbor Pools. Name: "Harbor Pools operations retainer". Billing model: Retainer. Start 2026-10-01, end 2027-03-31.
- Line 1: "Monthly retainer", unit Month, quantity 6, unit price $4,000.00, schedule "Even over term". Total $24,000.00.
- Line 2: "Team workshops", unit Session, quantity 2, unit price $2,500.00, schedule "As delivered". Total $5,000.00.

The system creates the contract (term six months), one project with the same name, and for line 1 six Scheduled revenue rows of $4,000.00, one per month from October to March. Line 2 gets no rows yet. The contract page shows a contract value of $29,000.00, with $24,000.00 scheduled.

### 2. The project

On the project page the owner adds tasks: "Map intake to proposal handoff", "Build proposal drafting workflow" and "Workshop 1". The project is linked to its Basecamp project in "Mirror only" mode, so Basecamp to-dos appear on the project page without creating tasks. When a Basecamp to-do is assigned to the owner, the board rule adds a card to Inbox on the default board.

### 3. The client portal

The owner shares "Build proposal drafting workflow" with the client title "Proposal drafting workflow" and a short client description, then gives portal access to the Harbor Pools operations contact. That contact signs in with their own email and sees one shared task, and the agreement as two lines with quantities and no prices.

### 4. Time and expenses in October

Across October the owner logs 30 hours to the project, mostly from the week grid, in the Discovery, Build and Training categories. Each entry is rounded to 15 minutes, approved automatically, and stamped with the $100.00 rate. Labor cost for the month is $3,000.00.

On 14 October the first workshop is delivered. The owner records a delivery of 1 session on line 2. This creates a revenue row of $2,500.00 dated 14 October and sets the line to 1 of 2 delivered.

Workshop handouts cost $150.00, paid on the firm's Mercury card on 13 October. The owner adds an expense: project Harbor Pools, Materials, $150.00, with a receipt link.

### 5. Invoices and the bank

Two invoices go out from Mercury: $4,000.00 dated 1 October for the retainer, and $2,500.00 dated 15 October for the workshop.

After the next sync, the owner opens "Map Mercury customers" and maps the Mercury customer for Harbor Pools to the Harbor Pools account. That account has exactly one contract in force, so both invoices link to it automatically.

The client pays the retainer invoice by card. $3,883.70 arrives in checking on 6 October: the invoice less a card fee of $116.30 (2.9% of $4,000.00 is $116.00, plus $0.30). The Bank page suggests the Harbor Pools contract with the reason "Matches invoice … less the card fee." The owner confirms. The match records the invoice and the $116.30 fee.

The workshop invoice is paid in full by bank transfer on 28 October. The amount equals the invoice, so the same suggestion appears and is confirmed.

The $150.00 card charge is suggested against the handouts expense (same amount, within five days) and confirmed.

Receivables for October now show, for the contract: earned $6,500.00, invoiced $6,500.00, collected $6,500.00 with card fees of $116.30 shown apart.

### 6. The month report

For October the period report shows for Harbor Pools:

| Figure | Amount |
| --- | --- |
| Revenue | $6,500.00 ($4,000.00 retainer + $2,500.00 workshop) |
| Labor cost | $3,000.00 (30 hours at $100.00) |
| Expense cost | $150.00 |
| Total cost | $3,150.00 |
| Margin | $3,350.00 |
| Margin percent | 51.5% |
| Realized rate | $216.67 an hour |

Until the month is closed this is calculated live.

### 7. Closing October

On 2 November the owner opens Home. The checks have run on their own, October is In review, and "The close needs you" lists the open items:

- **Cutoff.** "The owner logged no time on 6 weekdays in October. Is that right?" Those were days spent on other clients and internal projects that happened to have no entries. The owner logs two forgotten half-days to an internal project; at the next run the still-open question is updated to list fewer days, and the owner answers "Yes, nothing to log on those days".
- **Cash and billing.** "Have all invoices for October gone out from Mercury?" The detail notes that Mercury shows an invoice dated in the month for the contract. The owner answers "Yes, all sent".
- **Cash and billing.** "Is October reconciled and closed in Mercury Books?" The owner checks Mercury and answers "Yes, reconciled and closed in Books".

Nothing else is raised: all time is approved and carries a cost, the expense has a receipt and a bank match, both payments are matched, the bank was synced after month end, no invoice is overdue, and the project's margin is positive with cost against it.

Financials now shows every step done and the lock step Ready. The owner presses Close and confirms. The system:

- stores a snapshot for each project with activity in October, version 1;
- marks October's time entries and the expense as Locked;
- marks the $4,000.00 retainer row and the $2,500.00 delivery row as Recognized;
- sets October to Closed with its totals and a checksum, and writes a Close audit event.

From here on, October's report reads the snapshot. If a missed hour turns up later, the owner either logs it in November flagged as a prior-period adjustment, or reopens October with a reason, corrects it, and closes it again as version 2.

## Questions people ask

**Does an invoice or a payment create revenue?**
No. Revenue comes only from the contract schedule, recorded deliveries, approved hours on hour lines sold "As delivered", and manual adjustments. Invoices and payments show what was billed and collected (`src/domain/invoices.ts`, `src/domain/bank.ts`).

**Can Practice Ops move money or change anything in Basecamp?**
No. The Mercury and Basecamp clients can only read, from a fixed list of addresses, and tests fail the build if that changes (`src/integrations/mercury.ts`, `src/integrations/basecamp.ts`).

**What is the difference between a billing rate and a cost rate?**
A cost rate is the internal hourly cost of a person and produces labor cost. What the client pays is the unit price on a contract line. There is no per-person billing rate.

**If I change someone's cost rate, do past time entries change?**
No. The rate is frozen onto each entry when it is saved and is looked up again only if the entry's person, project or date changes.

**Why can I not edit a time entry from last month?**
The month is closed and the entry is Locked. Log a correcting entry in the open month flagged as a prior-period adjustment, or have someone with "Reopen periods" reopen the month.

**Can an agent close the month by itself?**
No. Closing, reopening and waiving are human decisions that need a confirmation token issued after a person sees a summary. The agent also may not answer close questions itself; it relays the person's answer.

**What happens to a close question I already answered if the data changes?**
It reopens at the next run of the checks. Each finding carries a fingerprint, and a changed fingerprint puts an answered or waived item back to Open.

**Can I close a month while an earlier one is open?**
Not if the earlier month has any time, revenue or expenses. Months close in order.

**What does a client see in the portal?**
Only tasks a person has shared, under their client wording, and the agreement's lines with quantities. Never prices, hours, cost, margin, internal tasks or another client.

**Why did a payment get no suggested match?**
Either no invoice fits on amount and date and no single contract's account name matches the payer, or two invoices fit, in which case the system offers nothing and leaves the choice to a person.

**Do I have to match every bank transaction?**
No. Only posted money received on a bank account must be matched to a contract or given a reason before the month can close. Spending is categorized in Mercury's own bookkeeping.

**What does the "Assigned" scope do?**
It limits a permission to projects where the user is a team member. A Contributor with "View projects" at scope Assigned sees only those projects and the tasks, time and expenses in them.

**Why does a contract past its end date show no revenue?**
The schedule stops at the line's end date. The close asks about a contract that is past its end date and still Active; extend the end date and the line if the work continues, or mark the contract Completed.

**Where do I change the rounding increment or turn off auto-approve?**
Settings, Time tab, or `update_setting`. Both need "Manage settings and picklists".

**Is there a way to try an agent action without changing anything?**
Yes. Every agent write accepts `dry_run`, which runs every check and returns exactly what would change.
