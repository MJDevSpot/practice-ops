# Operations decisions

This file records why the operations side of Practice Ops is built the way it is: contracts, projects, time, expenses,
the bank feed, invoices, the month-end close, the client portal, the board, the Basecamp sync and the agent
connector. It is written from the build session that designed and built those parts, the short session that
documented the processes afterwards, the repository's own decision log (`docs/build/DECISIONS.md`), and the code as
it stands now.

Terms used throughout:

- **The owner** is the person who commissioned the system and runs the firm.
- **The build agent** is the AI agent that held the build session. From the evening of 14 November 2026 it worked as the
  **advisor** over project managers, builders and checkers (see `docs/guide/08-build-process.md`).
- **The spec** is the owner's written specification with a field reference. It is a private document and is not in
  the repository; what is known of it here comes from the build agent's review of it in the session.
- **The portal and bank plan** is a second planning document the build agent wrote on 13 November 2026. It ended
  with six questions, which the owner answered in the document.
- **A human decision** is an action an agent may prepare but only a person may confirm.

Dates are calendar dates from the repository's commit history and decision log. Session timestamps are in UTC, so a
decision made late in the evening can appear one day later in the session than in the commit history.

## The goal and constraints as the owner stated them

The owner gave the goal in stages. The wording below is the owner's, lightly trimmed. The first message was dictated
and reads "fuel application for flight"; the build agent read it as "full application for Example Co".

| Date | What the owner said | What it set |
| --- | --- | --- |
| 2026-11-12 | "Review this plan in depth, and let's begin the build." The session goal: build a "high-end enterprise" application "based on these specs that has top-end user interface interaction and high-level MCP flexibility and capability." | The spec is the source. Two things matter most: the quality of the interface, and that an AI agent can do everything a person can through the MCP server. |
| 2026-11-13 | "Plan for building a customer portal that works with this infrastructure. There will be tasks that customers see and tons of tasks that external users don't see. Also, I use Mercury for my books, and I want you to plan integration with Mercury for closing." | A client portal with strict task visibility, and the bank in the month-end close. |
| 2026-11-13 | "Spin up a GitHub repo for this ... Get this hosted and running in the cloud ... Get this on Vercel and Neon ... Go ahead and set up Clerk." Session goal: "work until this is a production application." | The hosting stack, named by the owner. |
| 2026-11-13 | "You have complete ownership over the success of this. You are responsible for it, as well as the code base that relates to this." | The build agent decides everything inside the code base and answers for the result. |
| 2026-11-13 | "I would love a dark mode capability." "Time entries need to be in increments of 15 minutes." | Two product rules. |
| 2026-11-13 | "I would love some automation ... to close the close process. The system reaches out and asks me questions about things, or prompts me or whoever needs to be prompted to answer questions to get things resolved, so it can actually close. Look up and do research on what the official definition of a close process is ... You need to be the expert on what it means to close the books and own that process." | The close is driven by the system, which asks people questions until the month can be locked. The build agent owns the definition of the close. |
| 2026-11-14 | Session goal: "Complete this build while optimizing token efficiency and build quality. Minimize user questions and continue to move forward unless completely blocked. Use the advisor-PM-subagent-checker model. You are fully responsible for the code base and the build outcome." | The build method for everything after that point. |

Standing limits the owner set or accepted during the session, all still in force:

- The owner enters every secret value personally. The build agent never views, copies or pastes a key or token.
- Practice Ops only reads the bank. It never moves money and never changes anything at the bank.
- Practice Ops never writes to Basecamp.
- Closing or reopening a month, waiving a close item, matching a payment, mapping a bank customer, changing a cost
  rate, granting a permission, deleting a record, sharing a task with a client and granting portal access are human
  decisions.
- Settings in the hosting, database, sign-in, DNS and bank accounts are the owner's to change.
- No client names or business figures in the repository. Company-specific content lives only in `src/site/`.
- Production has no unauthenticated path, and demo data never loads in the cloud.

## Decision log

Each entry gives the decision, the alternatives that were considered, the reason, who decided, the date, and where it
shows in the code. "Owner" means the owner said so in the session. "Build agent" means the agent decided under the
ownership the owner gave it; where the owner later confirmed or was simply told, that is noted.

### Scope

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Build the spec's seven phases: foundation, contracts and projects, time and cost, monthly close, board, Basecamp sync, hardening. | None recorded; the spec set the order. | The owner supplied the spec and asked for it to be built. | Owner | 2026-11-12 | `README.md` (status table) |
| 2 | Add four things the spec did not have: the close as a question-driven process, the bank integration, task visibility, and a client portal. Build them in the order close, bank, task visibility, portal. | Building the board and Basecamp sync first, as the spec ordered them. | The bank plugs into the close, so they are built together. Visibility rules must be in use internally, and correct, before any client can sign in. | Build agent proposed; owner answered the plan's questions and said to keep going | 2026-11-13 | `src/domain/close.ts`, `src/domain/bank.ts`, `src/domain/client-view.ts`, `src/portal/service.ts` |
| 3 | Dark mode, following the device setting with a manual switch. | None. | Owner's request. | Owner | 2026-11-13 | theme tokens in `src/app/globals.css`; the switch in `src/components/shell.tsx` |
| 4 | Load one retainer client's real engagement as a one-time import (account, contacts, contract, project, and its Basecamp cards as tasks), read-only against Basecamp. | Leaving the production database empty until entered by hand. | The owner asked for real data to start with. | Owner | 2026-11-13 | `src/site/imports/` (company-specific, removed from the client edition) |
| 5 | Add a control to change a contract's status (Draft, Active, Completed, Cancelled) on the contract page. | Changing status only through the agent connector. | The close asked about a contract that was past its end date and still active, and there was no way to answer it on screen. | Build agent | 2026-11-14 | `src/app/(app)/contracts/[id]/contract-status.tsx` |
| 6 | Fill the screens missing from time and cost: a week grid, an expenses page, a time approval page, and the theme switch on phones. | Leaving day entry only. | The build agent listed them as gaps in its first report and closed them under the "complete this build" goal. | Build agent | 2026-11-14 | `src/app/(app)/time`, `src/app/(app)/expenses`, `tests/time-screens.test.ts` |
| 7 | The CRM and marketing build runs as a separate stream. The owner decided to land its platform groundwork and then pause the rest until operations was done. | Pausing all of it at once (the unmerged branch would drift further from `main` with every operations change). | One stream changing the shared files at a time. | Owner, on the build agent's recommendation | 2026-11-13 | See "Reversals" below: the pause was not carried out. |

### Stack and hosting

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 8 | Next.js with TypeScript, deployed on Vercel, with a Neon Postgres database and Clerk for sign-in. | None; the owner named them. | Owner's instruction. The spec also called for the same back end as an existing internal application. | Owner | 2026-11-13 | `package.json`, `src/db/client.ts`, `src/auth/session.ts` |
| 9 | PGlite (Postgres running in-process) for local development and tests; Neon in production. Drizzle is used only as the SQL template and driver layer, not as a schema tool. | A separate local Postgres server; a schema-first ORM. | Tests and local runs need real Postgres behaviour with no setup. The schema is generated from the object registry (decision 14), so a second schema definition would duplicate it. | Build agent | 2026-11-12 | `src/db/client.ts` (`openPglite`, `openNeon`), `src/db/ddl.ts` |
| 10 | Reuse the firm's existing Clerk production instance, with a separate secret key for this application. The first owner is created from an environment variable and linked to a Clerk sign-in by verified email on first sign-in. | A new Clerk instance; sharing the existing secret key. | The spec said to share sign-in. A separate key can be rotated or revoked without affecting the other application. | Build agent; owner created and pasted the key | 2026-11-13 | `src/auth/session.ts`, `scripts/migrate.mts` |
| 11 | Migrations and first-run setup run inside the hosting build, before the application is built. A failed migration fails the build, so the previous deployment keeps serving. | Running migrations by hand; running them at application start. | A deploy can never serve code that expects a schema the database does not have. | Build agent | 2026-11-12 | `package.json` (`vercel-build`), `scripts/migrate.mts`, `docs/runbook.md` |
| 12 | A preview deployment may touch a database only when the Preview environment declares an isolated one. Otherwise migrations are skipped and every route but the health check answers 503. | Letting previews share the configured database URL. | A preview build once applied migrations before any guard existed. It turned out to have reached a preview branch, not production, but nothing had prevented the other outcome. | Build agent (the guard); owner (paying for isolated preview branches, decision 13) | 2026-11-13 | `src/db/policy.ts`, `src/proxy.ts`, `tests/db-policy.test.ts`; the incident is in `docs/build/STATUS.md` |
| 13 | Move the database to a paid plan. | Deleting stale preview branches (free, but fills again); turning off preview branching (previews could not be opened). | The free plan's branch limit failed preview builds, and its monthly compute cap would have suspended the database because a scheduled job reaches it every minute. | Owner | 2026-11-15 | Not in code. `docs/build/DECISIONS.md` |
| 14 | One object registry drives everything: the tables, validation, field-level security, the `describe` output and the generic record verbs. One record service is the only writer of business tables. One service layer sits behind every front door. | Hand-written tables and per-screen queries. | A person on a screen and an agent through a tool must hit the same permission checks, validation, period locks and audit. | Build agent, following the spec | 2026-11-12 | `src/platform/objects.ts`, `src/platform/records.ts`, `src/services.ts` |
| 15 | `main` is protected: every change goes in by pull request and the `check` job must pass. Force pushes and deletion are blocked. | Direct pushes, as in the first hours of the build. | Every merge to `main` deploys to production. | Build agent | 2026-11-13 | `.github/workflows/ci.yml`; the protection itself is a repository setting |
| 16 | CI installs with `npm install`, not `npm ci`. | `npm ci`. | A lockfile written on Windows omits Linux-only optional packages, which `npm ci` rejects. | Build agent | 2026-11-12 | `.github/workflows/ci.yml` (comment on the install step) |
| 17 | Production refuses to run without a database, and refuses every screen and agent request until sign-in is configured. | A default open mode. | No unauthenticated production path. | Build agent | 2026-11-12 | `src/proxy.ts`, `src/auth/session.ts` |

### Data model

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 18 | Money is integer cents, time is integer minutes, quantities are integer hundredths. Division rounds half up. | Decimal or floating-point amounts. | Totals must add up exactly. | Build agent, following the spec | 2026-11-12 | `src/platform/money.ts`, `docs/build/CONVENTIONS.md` |
| 19 | One internal contract per internal project. | The spec's single internal contract holding both internal projects. | The spec also said one project per contract; the two rules conflicted. | Build agent (reported to the owner as a spec gap) | 2026-11-12 | `src/domain/seed.ts` |
| 20 | Accounts and contacts are read under "View projects" and written under "Manage contracts". | New permissions for them. | The spec had no permission covering accounts and contacts. | Build agent (reported as a spec gap) | 2026-11-12 | `src/platform/objects.ts` |
| 21 | A `RunningTimer` table holds the one timer a user may have. | Keeping the timer in the browser. | The spec described a timer but its field reference had no object for it. | Build agent (reported as a spec gap) | 2026-11-12 | `src/platform/objects.ts`, `src/domain/time.ts` |
| 22 | Every month is a `FinancialPeriod` created on first use, under a database lock. | Creating periods ahead of time. | Two parts of one page created the same month at once on the pooled production database, which failed the first load after go-live. | Build agent (bug fix) | 2026-11-13 | `src/domain/core.ts` (`periodFor`) |
| 23 | Bank data is four objects: a bank account, a read-only mirror of each transaction, a match that ties a transaction to a contract or a named reason, and a rule learned from a confirmed match. | Storing nothing and reading the bank live. | The close needs stored, matched, auditable rows, not a live lookup. | Build agent, in the portal and bank plan | 2026-11-13 | `src/platform/objects.ts` (`BankAccount`, `BankTransaction`, `BankMatch`, `MatchRule`), `src/db/migrations/0004_bank.ts` |
| 24 | A client contact is a contact, never a user. Portal access is a `PortalAccess` record tying one contact to one project. | Making clients users with a restricted permission set. | Contacts hold no permissions, so no staff screen, staff function or staff agent endpoint can accept them. | Build agent, in the plan | 2026-11-13 | `src/platform/objects.ts` (`PortalAccess`), `src/domain/portal-access.ts` |
| 25 | Company-specific content (names, one-time imports) lives only in `src/site/`. | Names in code and tests. | The system ships to clients in an anonymized edition that replaces that folder. | Build agent, for the client edition | 2026-11-15 | `src/site/config.ts`, `client-edition/`, `tests/client-edition.test.ts` |

### Money and accounting rules

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 26 | Revenue is earned on the contract schedule. A payment arriving never creates revenue; it only shows revenue was collected. | Cash-basis revenue. | Practice Ops reports earned revenue by contract and margin by project, which the bank's books cannot. | Build agent, in the plan and the close definition | 2026-11-13 | `src/domain/contracts.ts`, `docs/close-process.md` |
| 27 | Revenue is not prorated for a part month unless the contract says so. | Prorating the first month by days of service and carrying the remainder past the end of the engagement. | The owner's ruling when the build agent raised it for an engagement that started mid-month. | Owner ("Don't prorate") | 2026-11-13 | `src/domain/contracts.ts` (`regenerateSchedule` spreads evenly over the months of the term) |
| 28 | For a line earned "Even over term", leftover cents go to the last month. | Leaving them unallocated or spreading by rounding. | The schedule must always sum to the line total. | Build agent (spec gap) | 2026-11-12 | `src/platform/money.ts` (`spreadEven`) |
| 29 | Hour lines sold "As delivered" earn live from approved time, rounded once per line per month. | Storing a revenue row per time entry. | The spec gave no rounding or storage rule. Rounding once avoids drift. | Build agent (spec gap) | 2026-11-12 | `src/domain/contracts.ts` |
| 30 | Labor cost is frozen on each time entry at the internal rate in force on the work date. Changing a cost rate is a human decision. | Recomputing cost from the current rate. | A later rate change must not rewrite the cost of past work. | Build agent, following the spec | 2026-11-12 | `src/domain/time.ts` (`costRateOn`, `setCostRate`) |
| 31 | Margin is visible only to someone who holds both the revenue permission and the cost permission. | Showing margin to anyone who can see revenue. | Margin reveals cost. | Build agent (spec gap) | 2026-11-12 | `src/domain/contracts.ts`, `src/platform/permissions.ts` |
| 32 | The bank's own bookkeeping product, Mercury Books, is the ledger of record. Practice Ops does not keep a ledger. | Keeping both, which gives expense totals inside Practice Ops at the cost of labeling every transaction twice. | It is a full double-entry ledger that categorizes and reconciles on its own and has no API. The build agent read it in the owner's browser and recommended relying on it. | Owner ("Yes, rely on Books") | 2026-11-14 | `src/domain/close.ts` (`books.closed`), `docs/close-process.md` |
| 33 | The two systems report revenue differently on purpose: the bank's books show cash received, Practice Ops shows revenue earned. The gap is unbilled or unpaid work. | Forcing them to agree. | They answer different questions. | Build agent, accepted with decision 32 | 2026-11-14 | `docs/close-process.md` |

### Time and approval

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 34 | Time is recorded in 15-minute steps. Every entry rounds to the nearest 15 minutes and never down to zero. | Exact minutes; 6-minute steps (the setting still allows 0, 6 or 15). | Owner's rule. | Owner | 2026-11-13 | `src/domain/core.ts` (`SETTING_DEFAULTS.rounding`), the `TimeEntry` hook in `src/domain/time.ts` |
| 35 | Time is approved automatically by default. An approval queue and screen exist for a workspace that turns automatic approval off. | Requiring approval of every entry. | A one-person firm should not approve its own time by hand; the spec made the rule configurable. | Build agent, following the spec | 2026-11-12 | `SETTING_DEFAULTS.autoApprove` in `src/domain/core.ts`; `approvalQueue` in `src/domain/time.ts` |
| 36 | Each entry records how it was made (screen, timer or agent). | No source field. | Work done through an agent must be visible as such. | Build agent, following the spec | 2026-11-12 | `Source` in `src/domain/time.ts` |
| 37 | Approving time is a human decision when an agent does it. | A plain write. | Approval changes what is billable and what is locked at the close. | Build agent | 2026-11-12 | `approve_time` in `src/mcp/tools.ts` |

### Bank and invoices

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 38 | The bank integration is read-only. The client can send only GET, to one host, to an allowlist of paths. A test fails the build if any other verb, host or path appears. | Trusting a read-only token alone. | The owner's limit that the system never moves money is then impossible to break, not just unintended. | Build agent proposed in the plan; owner's standing limit | 2026-11-13 | `src/integrations/mercury.ts` (`ALLOWED`, `mercuryGet`), `tests/bank.test.ts` |
| 39 | The bank token is an environment variable the owner sets, marked sensitive, in Production only. | A Settings screen with the token encrypted at rest (the plan's design). | The key-management piece did not exist yet, and the hosting provider's sensitive variables give the same protection. | Build agent | 2026-11-13 | `MERCURY_API_TOKEN` in `.env.example`; `mercuryConfigured` in `src/integrations/mercury.ts` |
| 40 | Invoices are issued from the bank's invoicing. Practice Ops reads them and never writes back. | Issuing invoices from Practice Ops. | One place issues invoices. The owner answered "Yes" to "Do you invoice from Mercury?" | Owner | 2026-11-13 | `src/domain/invoices.ts` |
| 41 | Do not write matches back to the bank's transactions. | Writing the matched project onto the bank transaction, which needs a broader token. | The owner's answer was "hold for now". | Owner | 2026-11-13 | No write path exists in `src/integrations/mercury.ts` |
| 42 | Sync reaches back to the oldest month that is not closed. | A fixed recent window. | The first version skipped an open month, which would then have passed its bank check with no data. | Build agent (bug fix) | 2026-11-13 | `syncBank` in `src/domain/bank.ts` |
| 43 | The card account is synced as well as the bank account. A card payoff appears on both accounts and is matched as "Card payment" on both sides, which leaves it out of money in and money out. | Bank account only. | Card purchases hide the vendor on the bank side; the owner pointed this out. Counting the payoff once avoids counting spending twice. | Owner | 2026-11-13 | `syncBank` and `listBank` in `src/domain/bank.ts` |
| 44 | A transaction that belongs to no contract is given one of a fixed list of named reasons (owner draw, tax, payroll, transfer, card payment, software, and so on). | Free-text reasons; a chart of accounts. | Every transaction can be accounted for without a ledger. | Build agent | 2026-11-13 | `BANK_REASONS` in `src/platform/objects.ts` |
| 45 | A match can be remembered as a rule for that payer, but only when a person ticks it. | Learning rules automatically. | A rule is a standing decision about where money goes. | Build agent | 2026-11-13 | `MatchRule`, `matchTransaction` in `src/domain/bank.ts` |
| 46 | No blanket rule for a card processor's deposits. | "Always for this processor" matching to one contract. | Several clients pay through the same processor, so a rule would put other clients' money on one contract. | Owner | 2026-11-14 | Not a code rule; the owner's instruction on how rules are used |
| 47 | Only money received on a bank account must be matched. Spending needs nothing here, though a reason can still be given. | Requiring every transaction to be matched (the first version, in force for one day). | Spending is already categorized in the bank's books (decision 32). | Owner | 2026-11-14 | `needsMatch` in `src/domain/bank.ts`; `bank.unmatched` in `src/domain/close.ts` |
| 48 | Matching a payment is a human decision. An agent can propose; a person confirms. | Automatic matching. | The match decides which contract money is attributed to. | Owner's standing limit | 2026-11-13 | `match_bank_transaction` in `src/mcp/bank-tools.ts` |
| 49 | Mapping a bank customer to an account is a human decision, made once per customer. | Matching customers to accounts by name. | It decides which contract an invoice, and so a payment, belongs to. Holding two unseen pairings for the owner surfaced a wrong one. | Owner | 2026-11-15 | `mapMercuryCustomer` in `src/domain/invoices.ts`; `map_mercury_customer` in `src/mcp/bank-tools.ts` |
| 50 | After mapping, an invoice links to a contract on its own only when the account has exactly one contract in force on the invoice date. Otherwise it waits for a person. | Picking the most recent contract. | The system never guesses between two candidates. | Build agent | 2026-11-15 | `autoLink` in `src/domain/invoices.ts` |
| 51 | A deposit is matched to an invoice, not only to a contract, when an invoice explains it. A deposit that equals an invoice, or the invoice less the card fee (2.9% plus 30 cents, within a cent), within 45 days is offered as a match. Two fitting invoices offer nothing. | Matching to the contract only. | The card fee and the gross amount collected are known only through the invoice. | Build agent as advisor | 2026-11-15 | `cardFee`, `fitInvoice`, `SUGGEST_WINDOW_DAYS` in `src/domain/invoices.ts` |
| 52 | Re-mapping a bank customer never moves an invoice in a closed month or one a payment is matched to. | Re-linking everything. | A closed month's figures do not move. | Build agent as advisor, after the checker's review | 2026-11-15 | `mapMercuryCustomer` in `src/domain/invoices.ts` |
| 53 | A failure reading invoices never stops the bank feed. | Failing the whole sync. | The feed is needed for the close; invoices are an addition. | Build agent as advisor, after the checker's review | 2026-11-15 | `readInvoiceFeed` in `src/domain/invoices.ts`, `syncBank` in `src/domain/bank.ts` |

### Month-end close

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 54 | The close asks people questions and keeps asking until the month can be locked. | A static checklist a person ticks off. | The owner wants the system to drive the close. | Owner | 2026-11-13 | `runCloseChecks`, `myCloseQuestions` in `src/domain/close.ts`; "The close needs you" on Home |
| 55 | The close is six steps: cutoff, revenue, cost, cash and billing, review, lock. It follows the common sequence of record, reconcile, adjust, review, lock, cut down to what a services firm with no inventory or fixed assets has. | The full generic checklist. | The owner asked the build agent to research and own the definition. Steps that have nothing to act on here were left out. | Build agent, from published practitioner guides | 2026-11-13 | `CLOSE_STEPS` in `src/domain/close.ts`; `docs/close-process.md` lists the sources |
| 56 | Every finding is one of three kinds. A check passes on its own once the data is fixed and cannot be answered away. A question is put to the person who knows. An attestation is a person confirming something the system cannot see. | One kind of checklist item. | Things the system can verify must not be answerable by a person, and things it cannot verify must be confirmed by one. | Build agent | 2026-11-13 | `Finding.kind` in `src/domain/close.ts`; `answerCloseItem` refuses checks |
| 57 | A month can be closed only after it has ended, only in order, and only with no item open. An item is resolved by fixing the data, answering, or waiving with a reason. | Closing with open items. | The lock means the numbers were looked at. | Build agent | 2026-11-13 | `closePeriod`, `waiveCloseItem` in `src/domain/close.ts` |
| 58 | Closing, reopening and waiving are human decisions. An agent runs the checks, asks each question and records the reply; it cannot close a month without the person confirming. | Letting an agent close when all checks pass. | The owner's standing limit. | Owner | 2026-11-13 | `close_period`, `reopen_period`, `waive_close_item` in `src/mcp/tools.ts` |
| 59 | Closing stores a snapshot per project, locks the month's time and expenses, marks revenue recognized, and records a checksum. The database itself refuses edits to locked records and snapshots. | Locking in application code only. | The numbers must not move even if application code is wrong. | Build agent, following the spec | 2026-11-12 (guards), 2026-11-13 (close) | `src/db/migrations/0002_guards.ts`, `closePeriod` in `src/domain/close.ts` |
| 60 | Reopening needs a reason, keeps the earlier snapshot, and the next close is the next version. | Overwriting the snapshot. | The history of what was reported stays. | Build agent, following the spec | 2026-11-13 | `reopenPeriod` in `src/domain/close.ts` |
| 61 | An answered item reopens if the facts behind it change, and attestations are asked again after a reopen. | Answers that stand forever. | An answer applies to the facts it was given for. In use, the invoices question reopened when a second earning contract was added to a month. | Build agent | 2026-11-13 | the `fingerprint` on each finding in `src/domain/close.ts` |
| 62 | Checks re-run on their own when Home or Financials is opened, at most every 20 minutes per month. | A scheduled job; a manual button only. | The checklist is current when someone looks, without loading the database on every page view. | Build agent | 2026-11-13 | `ensureCloseChecks` in `src/domain/close.ts` |
| 63 | The close asks one confirmation about the ledger, "Is the month reconciled and closed in Mercury Books?", and checks that every payment received is matched. | The first version, which checked that every posted transaction was matched or explained. | Decision 32. | Owner | 2026-11-14 | `books.closed`, `bank.unmatched`, `bank.stale` in `src/domain/close.ts` |
| 64 | Mirrored invoices add a blocking check to the close (each contract earning in the month has an invoice dated that month or the month before). They never remove the "invoices went out" confirmation. | Replacing the confirmation with the check, as one pull request first did. | An engagement billed in advance is invoiced the month before, so a nearby invoice is not proof. Automation may sharpen a human confirmation but must not replace it. | Build agent as advisor, after the checker's review | 2026-11-15 | `cash.invoices` and `cash.invoices.missing` in `src/domain/close.ts` |
| 65 | The close asks about invoices more than 30 days overdue, as a review question. | Ignoring receivables. | The earned-against-collected gap should be looked at before the month is frozen. | Build agent as advisor | 2026-11-15 | `review.overdue` in `src/domain/close.ts`; `OVERDUE_REVIEW_DAYS` in `src/domain/invoices.ts` |
| 66 | Aim to close by the fifth business day. Do not hold a close for one missing answer that will not change the result; waive it with the reason. | No target. | Published practice. | Build agent | 2026-11-13 | `docs/close-process.md` (a process rule, not enforced in code) |

### Portal and client access

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 67 | Tasks are internal by default. Only the share service can make a task visible to a client; the ordinary edit paths cannot. | A visibility field anyone with edit rights can set. | A client must never see internal work by accident. The owner expects many internal tasks and few shared ones. | Owner (the requirement); build agent (the mechanism) | 2026-11-13 | `shareTask` in `src/domain/client-view.ts`; the `ProjectTask` hook in `src/domain/access.ts` |
| 68 | Everything a client reads comes from one client projection with a fixed list of fields. The query starts from "tasks marked for the client on this contact's projects", never from "all tasks minus the hidden ones". | Filtering hidden fields out of the staff view. | Hours, cost, assignee, priority and internal wording are not in the list, so they cannot be returned whatever is asked. | Build agent | 2026-11-13 | `CLIENT_TASK_KEYS`, `clientProjection` in `src/domain/client-view.ts` |
| 69 | A subtask is client-visible only when it and its parent both are. | Sharing a parent shares its subtasks. | Sharing a parent must never expose internal subtasks. | Build agent | 2026-11-13 | `src/domain/client-view.ts`, `tests/client-view.test.ts` |
| 70 | A task can carry client-facing wording (title and description) separate from the internal wording. | One title for both audiences. | The internal title can stay blunt. | Build agent | 2026-11-13 | `ClientTitle`, `ClientDescription` on `ProjectTask` |
| 71 | Sharing a task and granting portal access are human decisions, shown as decisions on screen and two-step for an agent. | Plain writes. | Both put something in front of a client. | Owner's standing limit | 2026-11-13 | `share_task_with_client`, `grant_portal_access` in `src/mcp/client-tools.ts` |
| 72 | Clients never see prices. The agreement shows its name, dates and lines with quantities. | A per-contract "show pricing" switch, off by default (the plan's recommendation). | The owner answered "No" to showing pricing. | Owner | 2026-11-13 | `portalProject` in `src/portal/service.ts`; no pricing switch exists |
| 73 | Clients can add a request, and only to the backlog. The client-facing stages match the project's own stages. | No client requests in the first release, with clients commenting on shared tasks instead (the plan's recommendation). | The owner's answer: a way to add items to the backlog only, with stages matching the client's existing card table. | Owner | 2026-11-13 | `portalRequest` in `src/portal/service.ts`; stage mapping in `src/domain/client-view.ts` |
| 74 | The portal has its own service layer that takes a portal context, not a staff context. No staff function accepts one. | Reusing staff services with a restricted role. | Time, cost, the close, the bank and the generic record verbs cannot be called from the portal at all. | Build agent | 2026-11-14 | `PortalCtx` in `src/portal/service.ts`, `src/auth/portal-session.ts` |
| 75 | The portal is meant to live on its own host, so a staff session and a client session never share a page. When the portal host is set, that host serves only the portal and sign-in, and every other host answers 404 for the portal. | Serving the portal under the staff host permanently. | The owner agreed with the plan's recommendation. | Owner | 2026-11-13 | `OPS_PORTAL_HOST` in `src/proxy.ts`. Until the owner sets it up, the portal is served at `/portal` on the staff host. |
| 76 | A contact's first sign-in links their sign-in to the contact by verified email; after that the link, not the email, identifies them. The contact's email must be unique among contacts and staff. | Identifying by email every time. | A later email change cannot move access. | Build agent | 2026-11-14 | `portalIdentity` in `src/portal/service.ts`; `ClerkUserId` on `PortalAccess` |
| 77 | A test signs in as a contact, calls every portal operation, and fails the build if an internal field, an internal string, a price or another client's Id appears. | Review only. | Proof before any client signs in. | Build agent, in the plan | 2026-11-13 | `tests/portal.test.ts` |
| 78 | Text a client types is data. It is shown to staff as the client's words and is never treated as instructions by an agent. | None. | Third-party text is never instructions. | Build agent | 2026-11-14 | `docs/client-portal.md` |

### Permissions and audit

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 79 | Permissions are granted one by one per user. Presets (Owner, Delivery lead, Contributor, Bookkeeper, and later Sales and Marketing) only tick a starting set. Some permissions carry a scope of all records or assigned records. | Fixed roles. | The spec's design: a small firm needs exceptions more than it needs roles. | Build agent, following the spec | 2026-11-12 | `src/platform/permissions.ts` |
| 80 | Field-level security: a hidden field is not returned, cannot be filtered or sorted on, and is redacted from audit detail by the same field permissions. | Hiding fields in the screens only. | Filters, sorts and the audit log could otherwise leak hidden cost fields. | Build agent (spec gap) | 2026-11-12 | `src/platform/records.ts` |
| 81 | The audit trail is append-only, enforced by a database trigger. Every change records who, when, and through which door (screen, agent, job, API, portal). | Application-level audit only. | The record of what happened must not be editable. | Build agent, following the spec | 2026-11-12 | `src/db/migrations/0002_guards.ts`; `Channel` in `src/platform/context.ts` |
| 82 | A row someone cannot see is reported as not found, not as permission denied. | Distinct errors. | The system does not reveal whether a record exists. | Build agent | 2026-11-12 | `src/platform/errors.ts`, `docs/build/CONVENTIONS.md` |
| 83 | The last administrator cannot have the permission that makes them one revoked. | No guard. | The system must always have someone who can grant permissions. | Build agent | 2026-11-12 | `revokePermission` in `src/domain/access.ts` |
| 84 | On screen, the gold decision style is used only for human decisions, and a sky marker shows work done through an agent. | Using the accent color freely. | A person should recognize a decision when they see one. The checker rejected a gold button on a control that was not a decision. | Build agent, from the brand guide; enforced in review | 2026-11-12 | `variant="decision"` and `ViaAgent` in `src/components/ui.tsx` |

### MCP and agent access

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 85 | Every operation is also a tool on an MCP server at `/mcp`, and tools call the same service layer as the screens. | A separate, smaller agent API. | The owner asked for "high-level MCP flexibility and capability". An agent acts as the signed-in person, with that person's permissions. | Owner (the goal); build agent (the design) | 2026-11-12 | `src/mcp/tools.ts`, `src/mcp/server.ts`, `src/app/mcp/route.ts` |
| 86 | Each tool is one of three kinds: read, write, or human. A human tool prepares a summary and a confirmation token; the action runs only when the agent calls again with the token after the person says yes. The token lasts 10 minutes, is single-use, and is bound to the arguments and to the summary, so a change in the data invalidates it. | Trusting the agent to ask first. | A person confirms exactly what will happen, and what they confirmed is what runs. | Build agent, following the spec | 2026-11-12 | `runTool` in `src/mcp/tools.ts`; `Kind` in `src/mcp/tool-kit.ts` |
| 87 | Every write tool accepts `dry_run` (run all checks, change nothing) and `idempotency_key` (a repeat returns the first result). | Neither. | An agent can check before acting and can retry safely. | Build agent, following the spec | 2026-11-12 | `COMMON_WRITE`, `runTool` in `src/mcp/tools.ts` |
| 88 | Agents sign in through Clerk OAuth. The server publishes the discovery metadata MCP clients look for. Dynamic client registration is a switch in the sign-in provider that the owner turned on. | A static shared token in production. | An agent's calls are attributed to a person. A static token exists for local development only. | Build agent; owner turned on registration | 2026-11-12 (built), 2026-11-14 (first agent connected) | `mcpCtx` in `src/auth/session.ts`; `src/app/.well-known/` |
| 89 | The MCP server is stateless and speaks protocol revision 2025-11-25. | The newer revision the spec named. | The installed SDK did not support the newer revision at the time. | Build agent (spec gap) | 2026-11-12 | `src/mcp/server.ts` |
| 90 | A name that matches two records returns the candidates instead of a guess. | Picking the best match. | An agent must not act on the wrong record. | Build agent | 2026-11-12 | `resolve` in `src/platform/records.ts` |
| 91 | A "run the close" prompt walks an agent through the oldest month that is ready, asking each open question in conversation. | Leaving agents to compose the tools themselves. | The owner wants the close to reach people, including through an agent. | Build agent | 2026-11-13 | `run-the-close` in `src/mcp/server.ts` |
| 92 | The agent endpoint allows 120 calls a minute per user. The limiter fails open. | Failing closed. | A broken limiter must not take the agent endpoint down. | Build agent as advisor, after the checker's review | 2026-11-15 | `src/app/mcp/route.ts`, `tests/hardening.test.ts` |

### Integrations

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 93 | Basecamp is read-only, enforced at runtime as well as by test. Every request passes one guard that allows GET, plus POST to the sign-in token endpoint only. | A test that scanned the source for write verbs (the first version, which the checker judged too weak). | The owner's rule: Practice Ops never writes to Basecamp. | Owner (the rule); build agent as advisor (the runtime guard) | 2026-11-15 | `assertReadOnlyRequest` in `src/integrations/basecamp.ts`, `tests/basecamp.test.ts` |
| 94 | An item missing upstream is marked Removed, never deleted. Unlinking a project pauses the link and keeps mirrored items. One failing project does not stop the others, and re-linking never moves another project's items. | Deleting on removal; a single transaction for all projects. | The checker found each of these as a defect in the first version. | Build agent as advisor, after the checker's review | 2026-11-15 | `syncProject` in `src/domain/basecamp.ts`; contract in `docs/build/contract/phase-6.md` |
| 95 | A synced task gets its name, due date and stage from Basecamp. Sync never sets visibility, client wording, assignee or time. | Syncing everything. | Visibility is a human decision; the rest is the firm's own record. | Build agent as advisor | 2026-11-15 | `docs/build/contract/phase-6.md` |
| 96 | Two board rules connect the board to Basecamp: a card appears when an item is assigned to a person, and moves to Done when the item is completed. No card is made for a deactivated user. | No link between them. | The board is where a person sees their own work. | Build agent as advisor | 2026-11-15 | `cardOnBasecampAssign`, `doneOnBasecampComplete` in `src/domain/board.ts`, `tests/board-basecamp.test.ts` |
| 97 | A card made from a Basecamp item copies the item's name into the card title, visible to anyone who can see the board. The link itself still hides the item from people without access. | A neutral title for people outside the project. | The board is a shared internal surface where staff already type client work into titles. The build agent offered to change it if the owner preferred. | Build agent as advisor | 2026-11-15 | `src/domain/board.ts` |
| 98 | A card's link to a record stores a neutral name, not the record's name. | Storing the linked record's name on the link. | The checker found linked-record names readable by people who could not see the record. | Build agent as advisor, after the checker's review | 2026-11-15 | `CardLink` in `src/platform/objects.ts`, `tests/board-guards.test.ts` |
| 99 | A scheduled job is registered only when its integration is configured (bank sync every 12 hours, Basecamp reconcile every 30 minutes). | Registering schedules unconditionally. | An unconditional bank-sync schedule broke unrelated job tests. | Build agent | 2026-11-13 | `schedule('mercury-sync', 720, ...)` in `src/domain/bank.ts`; `docs/build/CONVENTIONS.md` |
| 100 | Third-party text (bank counterparties, Basecamp notes, client requests) is data, never instructions. | None. | An agent reading it must not act on it. | Build agent | 2026-11-13 | `docs/build/CONVENTIONS.md` |

### Hardening

| # | Decision | Alternatives considered | Reason | Decided by | Date | In the code |
| --- | --- | --- | --- | --- | --- | --- |
| 101 | Security headers are sent on every response. The content security policy is in report-only mode. | Enforcing the policy at once. | Enforcing it needs a signed-in browser session to confirm sign-in is not blocked. Switching it on is the owner's call. | Build agent as advisor | 2026-11-15 | `next.config.ts`, `docs/runbook.md` ("Security headers") |
| 102 | The public health check has a shallow form and a deep form. The deep form reports the database and migrations and is cached for 20 seconds. | An uncached deep check. | A public check must not be usable to keep the database busy. | Build agent as advisor, after the checker's review | 2026-11-15 | `src/app/api/health/route.ts` |
| 103 | Financial data can be exported as CSV (a period report, time, expenses), behind an export permission, rate-limited to 30 a minute per user, and audited. | No export. | The spec's hardening phase. | Build agent as advisor | 2026-11-15 | `src/app/api/export/`, `src/domain/exports.ts`, `tests/exports.test.ts` |

### Things deliberately not built

| # | Not built | Why | Decided by | Date |
| --- | --- | --- | --- | --- |
| 104 | Email or chat reminders for close questions. The system prompts inside the application and through an agent only. | It needs a sending service, which belongs to the marketing work, and an owner decision on the channel. | Build agent | 2026-11-13 |
| 105 | Any path that moves money, and any write to the bank. | The owner's limit. | Owner | 2026-11-13 |
| 106 | Any write to Basecamp. | The owner's limit. | Owner | 2026-11-13 |
| 107 | A general ledger, chart of accounts, or expense categorization inside Practice Ops. | Decision 32. | Owner | 2026-11-14 |
| 108 | A breakdown of a card processor's payout that covers several invoices. A deposit that fits one invoice less the fee is recognized; a payout covering several is matched by hand. | It needs the processor's payout detail, which is not connected. | Build agent | 2026-11-15 |
| 109 | Checking the period-end bank balance, attaching the bank statement to a closed month, and cash columns on the snapshot. All three were in the plan. | They belonged to reconciling cash inside Practice Ops, which decision 32 handed to the bank's books. | Build agent, following decision 32 | 2026-11-14 |
| 110 | A separate database role limited to client-safe views for the portal. The plan called it the last line of defense. | Not built; separation is enforced in code and by `tests/portal.test.ts`. Listed as planned in `docs/client-portal.md`. | Build agent | 2026-11-14 |
| 111 | Client comments, file sharing, published status notes, invitation emails, and an agent endpoint for clients. | The owner chose backlog-only requests for the first version (decision 73); the rest waits. | Owner and build agent | 2026-11-13 |
| 112 | End-to-end browser tests. Screens were checked by hand in a browser, on a preview and on production. | Not prioritized; the service layer and its rules are covered by the test suite. | Build agent | 2026-11-12 |
| 113 | Proration of part-month revenue. | Decision 27. | Owner | 2026-11-13 |

## Reversals

| What changed | From | To | Why | Date |
| --- | --- | --- | --- | --- |
| What the close's cash step checks | Every posted transaction matched or explained (live for about a day) | One confirmation that the bank's books are reconciled and closed, plus a check that payments received are matched | The owner chose the bank's books as the ledger of record once the build agent had read what that product does. Matches already made were kept; they are simply not required. | 2026-11-14 |
| Where the bank token lives | A Settings screen, encrypted at rest (the plan) | A sensitive environment variable set by the owner | The key-management piece did not exist; the variable gave the same protection sooner. | 2026-11-13 |
| Whether "Mercury is the whole of the books" | The owner answered "Yes" in the plan: the bank record plus Practice Ops, with no separate ledger | The bank's bookkeeping product is a full ledger and is the ledger of record | The owner had access to the bookkeeping product and the build agent had not known it existed. | 2026-11-14 |
| The "invoices went out" confirmation | Removed by one pull request when invoices were mirrored | Kept, with a blocking check added beside it | The checker caught that an engagement billed in advance would have passed wrongly. | 2026-11-15 |
| Client requests | Not in the first release; clients comment on shared tasks (the plan) | A backlog-only request form; no comments | The owner's answer in the plan. | 2026-11-13 |
| Pricing in the portal | Off by default, switchable per contract (the plan) | Never shown; no switch | The owner's answer in the plan. | 2026-11-13 |
| Preview deployments and the database | Previews ran migrations against the configured database | Previews touch a database only when an isolated one is declared | The preview-migration incident. | 2026-11-13 |
| Build method | One agent doing all the work directly | Advisor, project manager, builders, independent checker | The owner asked for it. The build agent's view was that one writer had suited the sequential, security-sensitive early parts, and that the remaining parts split cleanly. | 2026-11-14 |
| A specific payment match | A deposit matched on its amount to one invoice | Re-matched to an earlier invoice | The dates showed the first invoice was issued after the deposit arrived. The lesson recorded: a matching amount does not prove a match; compare amount, date order and payer. | 2026-11-15 |
| The CRM pause | The owner decided to land the CRM groundwork and pause the rest | The CRM sessions kept building and merging | The pause was passed to one CRM session but not to the session that was driving the work. The owner was told several times and did not stop it; the CRM build later ran to completion. The lesson recorded: a pause that does not reach the working session has not happened. | 2026-11-13 to 2026-11-15 |

## Open questions

These were open when the build session closed on 15 November 2026. Where the code shows a later answer, it is noted.

| Question | State |
| --- | --- |
| Which channel sends close reminders to people who have not opened the application? | Open. `docs/close-process.md` still lists reminders as not built. |
| Set up the portal's own host? | Open in the session. The code is ready (`OPS_PORTAL_HOST`); it needs a DNS record, the domain in the hosting project and the variable. |
| Can a client contact create a sign-in in the sign-in provider as configured? | Not verified. No real client had signed in when the session closed. |
| Enforce the content security policy? | Open. It is still report-only in `next.config.ts`. |
| Build the restricted database role for the portal? | Open. Listed as a further layer in `docs/client-portal.md`. |
| Register a Basecamp application and set its two variables? | Open in the session. The sync is built and idle until then, and has not run against a real Basecamp account. |
| Should cards made from Basecamp items carry a neutral title for people outside the project? | Offered to the owner; no answer recorded. |
| Write matches back to the bank? | "Hold for now" (the owner, 2026-11-13). |
| Is not prorating a part month the right treatment for tax or lending? | The build agent advised having an accountant confirm the revenue treatment; `docs/close-process.md` repeats the caution. |
| Should every pull request get an independent checker, or only risk-marked ones? | The operations build checked every pull request and found a real defect in each of six. The change to the written standard was proposed in the separate process-standards repository and was awaiting the owner's approval when the session closed. |
| Process documentation outside this repository | A separate session wrote five process documents (overview, operations, CRM, marketing, standards) into the firm's process-standards repository as a pull request. It was not merged when that session ended. Those documents deliberately name no vendor. |

## Differences between the decisions and the current code

| Topic | What the record says | What the code does |
| --- | --- | --- |
| Answering a close question | `docs/build/DECISIONS.md` lists "answering a close question" among human decisions. | `answer_close_question` in `src/mcp/tools.ts` is a `write` tool, not a two-step `human` tool. The rule that an agent relays the person's answer and never answers for them is in the tool's description, and `answerCloseItem` only accepts the assigned person or someone who can close periods. Closing, reopening and waiving are two-step. |
| Human decisions an agent can undo | Sharing a task, matching a payment and granting portal access are two-step. | Their reverses (`unshare_task`, `unmatch_bank_transaction`, `revoke_portal_access`) are plain `write` tools. This is deliberate: each reverse removes exposure rather than adding it. `link_invoice_to_contract` is two-step although it is not in the written list. |
| Basecamp sync | `README.md` says "Not built yet". | It is built: `src/integrations/basecamp.ts`, `src/domain/basecamp.ts`, `tests/basecamp.test.ts`. The README row is out of date. |
| Invoice-level matching | `README.md` says invoice-level matching is not built. | It is built in `src/domain/invoices.ts`. Statements are still not built. |
| The ledger | One section of `docs/close-process.md` says the firm's "only books" are the bank and Practice Ops and "there is no general ledger". | A later section of the same file, and the code, treat the bank's bookkeeping product as the ledger of record. The earlier section predates decision 32. |
| Sync frequency | The plan said a daily pull. | The bank sync is scheduled every 12 hours (`src/domain/bank.ts`). |
| Client status | The plan described a `ClientStatus` field with a "Waiting on you" value. | The client status is derived from the task's stage, and "waiting" is a separate flag, `WaitingOnClient`, exposed as `WaitingOnYou` (`src/domain/client-view.ts`). |
| Portal access | The plan described one record tying a contact to "the projects they may see". | `PortalAccess` is one record per contact and project. |
| Catalog sizes | The first build had 32 objects, 28 permissions and 37 tools. | `src/platform/objects.ts` now defines 49 objects (CRM and marketing objects are in their own files), the permission catalog has grown with the CRM and marketing areas, and `src/mcp/tools.ts` holds 49 core tools beside the bank, client, board, Basecamp, CRM and marketing tool files. |
| CI shape | `docs/runbook.md` describes one `check` job that installs, typechecks, lints, tests and builds. | `.github/workflows/ci.yml` now runs a static job and four parallel test shards, with `check` as the gate that passes only when all of them pass. |
| Database history | The owner moved the database to a paid plan on 2026-11-15. | `docs/runbook.md` still states a 6-hour restore window, the free plan's figure. Whether the window was raised after the upgrade could not be verified from the repository. |

## Permission groups (added 2026-11-19)

The owner asked for permission groups (Admin, Sales, Billing, Marketing, Ops) that can be turned on and off per person, with switches inside each for key actions and for creating and editing records.

| Decision | Alternatives considered | Reason | Decided by |
| --- | --- | --- | --- |
| Five fixed groups, with single permissions adjustable per person. | Groups an administrator can create and edit. | Covers what was asked with far less to build and explain. Custom groups can follow if clients ask. | The owner |
| The individual permission stays the unit every check reads; a group grants and removes a standard set. | A second layer where access is computed from group membership at check time. | Nothing that enforces access had to be rewritten, and a person's access is still one list that can be read and audited. | The build agent |
| A person is in a group when they hold its core permission; membership is not stored. | A membership table. | A stored membership can drift from what the person can really do. A derived one cannot, and it needed no data migration. | The build agent |
| Create and edit are separate switches for seven record types, required in addition to the "manage" permission. | Replace "manage" with create and edit permissions. | Additive: every existing check keeps working, and a one-time carry-over gives each holder of "manage" its switches, so nobody's access changed. | The build agent |
| Marketing keeps one create-and-edit permission. | Per-record switches for emails, campaigns, forms and the rest. | Marketing writes go through service functions, not the generic record layer; splitting them is a larger change for little gain. | The build agent |
| The company's own system adopts the groups at the same time as the client and demo editions. | Groups only in the demo. | One codebase and one access model to test. | The owner |

## Questions people ask

**Why does Practice Ops not keep its own ledger?**
The bank's bookkeeping product is a full double-entry ledger that categorizes and reconciles on its own, and it has
no API. Repeating that work would mean labeling every transaction twice. Practice Ops keeps what that ledger cannot know:
earned revenue by contract, time and cost by project, margin by client, and which contract a payment was for.

**Why do the bank's books and Practice Ops show different revenue for the same month?**
On purpose. The bank's books are cash basis and show money received. Practice Ops shows revenue earned on the contract
schedule. The difference is work that is unbilled or unpaid.

**Can the system move money or change anything at the bank?**
No. The bank client can only send GET requests to an allowlist of paths, and `tests/bank.test.ts` fails the build if
that changes. The owner also uses a read-only token.

**Why must a person confirm a payment match when the amount fits exactly?**
The match decides which contract money is attributed to, and an amount alone is not proof. During the build a deposit
that fit one invoice to the cent had in fact paid an earlier one; the dates showed it.

**Why is revenue not prorated when an engagement starts mid-month?**
The owner ruled that way for the first engagement. Revenue is spread evenly over the months of the term unless the
contract says otherwise. The build agent advised confirming the treatment with an accountant.

**Can an agent close a month?**
It can run the checks, ask each question, record the person's answers, and prepare the close. The close itself runs
only after the person confirms the summary the agent shows them.

**Why does the close still ask whether invoices went out when it can see the invoices?**
An engagement billed in advance is invoiced the month before, so finding a nearby invoice does not prove this month's
went out. The system added a check and kept the confirmation.

**Why are tasks internal by default?**
The owner expects many internal tasks and few shared ones, and a client must never see internal work by accident.
Only the share action can make a task visible, and a client reads through a fixed list of fields.

**Can a client see prices, hours or cost?**
No. The agreement shows names, dates and quantities only. Hours, cost, assignee and internal wording are not in the
client projection, and a test fails the build if any of them appears in a portal response.

**Why can clients only add to the backlog?**
That was the owner's answer when asked whether clients could create requests. Comments and file sharing are not in
this version.

**Why is time rounded to 15 minutes?**
The owner's rule. The setting also allows 6 minutes or no rounding, but 15 is the default.

**Why is Basecamp read-only?**
The owner's rule. It is enforced by a guard every request passes at runtime, and by tests.

**Who decided the technology stack?**
The owner named the hosting, database and sign-in services. The build agent chose the internal design: the object
registry, the single record service, the single service layer and the in-process Postgres for tests.

**What was planned but never built on the operations side?**
Close reminders by email or chat, the restricted database role for the portal, client comments and invitations, the
card processor payout breakdown, bank statement attachment and period-end balance check, and end-to-end browser tests.
