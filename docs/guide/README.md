# Practice Ops guide

This guide explains how Practice Ops works and why it was built the way it was. It is written for someone who has not seen the build: a new team member, a client's administrator, or an AI agent that has to answer questions about the system.

Practice Ops is one application with three areas that share the same records:

- **Operations**: contracts, projects, time, expenses, invoices, bank, the month-end close, the board and the client portal.
- **CRM**: accounts, contacts, deals, quotes, activities, and email and calendar capture.
- **Marketing**: the email builder, broadcasts, sequences, forms, website tracking, scoring, automation, booking, text messages, ads, attribution and reports.

## Where to start

| If you want to know | Read |
|---|---|
| What the system does and what its terms mean | [01 Overview](01-overview.md) |
| How it is put together, hosted and secured | [02 Architecture](02-architecture.md) |
| What every table and field holds | [03 Data model](03-data-model.md) |
| How delivery, billing and the month-end close work | [04 Operations](04-operations.md) |
| How leads, deals and quotes work | [05 CRM](05-crm.md) |
| How emails are designed, checked and sent | [06 Marketing: email](06-marketing-email.md) |
| How forms, tracking, scoring, automation, booking, texts, ads and attribution work | [07 Marketing: engagement](07-marketing-engagement.md) |
| How the system was built and how to keep building it | [08 Build process](08-build-process.md) |
| Why a particular choice was made | [Decisions](decisions/README.md) |

Each chapter ends with a "Questions people ask" section. Search those first when you need a quick answer.

## How this guide is kept true

Every statement in the guide was written from the code or from the records of the build, and names the source file it came from. When the code changes, the chapter that describes it changes in the same pull request. If the guide and the code disagree, the code is right and the guide has a defect: fix the guide.

Day-to-day operating instructions (deploys, restores, incident steps) are in the [runbook](../runbook.md). The month-end close has its own procedure in [close-process.md](../close-process.md), and the client portal in [client-portal.md](../client-portal.md).
