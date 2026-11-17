# Decisions

These files record the choices made while the system was designed and built: what was decided, what else was considered, the reason, and who decided. They are drawn from the planning and build sessions and checked against the code.

| Record | Covers |
|---|---|
| [Operations](operations.md) | Contracts, projects, time, invoices, bank, the month-end close, the portal, permissions, agent access |
| [CRM and marketing architecture](crm-and-marketing-architecture.md) | The overall plan for the CRM and marketing build: scope, architecture, sending, consent, security, vendors, build roles |
| [CRM build, phases 0 to 3](crm-phases-0-to-3.md) | Foundation and CRM core, marketing email, forms, tracking, scoring, automation, booking |
| [CRM build, phases 4 to 8](crm-phases-4-to-8.md) | Text messages, ads, attribution and reports, hardening, marketing usability, closeout |
| [Client edition](client-edition.md) | How the anonymized edition for clients is produced |

## How to read an entry

Each entry gives the decision, the alternatives that were considered, the reason, who decided (the owner or the build agent), and where the decision shows in the code. Entries note where the code has since moved away from what was decided.

## How to add one

Add the entry to the record for its area in the same pull request as the change. State the alternatives you rejected and why; a decision without its reason cannot be revisited sensibly later.
