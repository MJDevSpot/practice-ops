# Practice Ops

A practice-management system and CRM for a services firm: accounts, contacts, deals and quotes, contracts,
projects, tasks, time, cost, profitability and the monthly close. Every operation is also a tool on an MCP server
at `/mcp`, so people and their agents work from the same records and the same permissions.

One deployment serves one company. "Practice Ops" and "Example Co" are placeholders.

## Make it yours

- `src/site/config.ts`: the company name, product name and tagline.
- `src/site/logo.tsx`: the logo (a text wordmark by default).
- `src/site/setup.ts`: optional one-time data loads that run after migrations.
- `.env.example`: every environment variable, with what it is for.

## Run it

```
npm install
npm run dev      # http://localhost:3210, local database, fictional demo data
npm run check    # typecheck, lint and tests
```

Stack: Next.js, TypeScript, Postgres (PGlite locally), Clerk for sign-in. The bank mirror (Mercury), mailbox
sync (Google) and file storage are optional and stay off until their environment variables are set.

This repository is generated; see `EDITION.md`.

## Documentation

The guide in [docs/guide](docs/guide/README.md) explains how the system works and why it was built this way: an overview, the architecture, the full data model, how operations, the CRM and marketing work, the build process, and the record of decisions.
