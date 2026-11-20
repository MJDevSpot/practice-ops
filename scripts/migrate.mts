/** Applies pending migrations and first-run setup to DATABASE_URL. Runs in the Vercel build, before the app is built. */
import { sql } from 'drizzle-orm';
import '../src/services';
import { migrate, openNeon, rows } from '../src/db/client';
import { databasePolicy } from '../src/db/policy';
import { ensureAccessSetup, loadActor } from '../src/domain/access';
import { bootstrap, ensureOwnerGrants } from '../src/domain/seed';
import { ensureCrmSetup } from '../src/crm/grants';
import { ensureMarketingSetup, ensureP3Setup } from '../src/marketing/setup';
import { ensureStarterTemplates } from '../src/marketing/starter-templates';
import { ensureP5Setup } from '../src/marketing/setup';
import { ensureAutomationSetup } from '../src/automation/setup';
import { ensureP4Setup } from '../src/marketing/sms-setup';
import { ensureP6Setup } from '../src/ops/setup';
import { makeCtx } from '../src/platform/context';
import { siteSetup } from '../src/site/setup';

const url = process.env.DATABASE_URL;
const policy = databasePolicy();
if (!policy.allowed) {
  // Preview and Production share DATABASE_URL on Vercel; a preview build must never connect to it.
  console.log('preview build: skipping migrations; no isolated preview database is declared');
} else if (!url) {
  console.log('migrate: DATABASE_URL is not set; skipping (local development migrates PGlite on start).');
} else {
  const handle = await openNeon(url);
  try {
    const applied = await migrate(handle);
    console.log(applied.length ? `migrate: applied ${applied.join(', ')}` : 'migrate: up to date');
    const email = process.env.OPS_OWNER_EMAIL;
    // The owner email is needed only to create the first user. A preview database branched from production
    // already has its users, and the Preview environment does not carry the owner email.
    const [hasUser] = await rows(handle.db, sql`select 1 from "app_user" limit 1`);
    if (!email && !hasUser) throw new Error('OPS_OWNER_EMAIL is required to create the first user.');
    if (email) {
      const made = await bootstrap(handle.db, { firstName: process.env.OPS_OWNER_FIRST_NAME ?? 'Owner', lastName: process.env.OPS_OWNER_LAST_NAME, email });
      if (made) console.log('migrate: first-run setup complete');
    } else {
      console.log('migrate: OPS_OWNER_EMAIL is not set and users exist; skipping first-run setup and owner-run imports');
    }
    const owners = await ensureOwnerGrants(handle.db);
    if (owners.granted || owners.widened) console.log(`migrate: owner grants +${owners.granted}, widened ${owners.widened}`);
    const access = await ensureAccessSetup(handle.db);
    if (access.verbs) console.log(`migrate: create and edit switches carried over: ${access.verbs} grants`);
    const crm = await ensureCrmSetup(handle.db);
    if (crm.granted || crm.pipeline || crm.contacts || crm.domains) console.log(`migrate: CRM setup: ${crm.granted} grants, default pipeline ${crm.pipeline ? 'created' : 'kept'}, ${crm.contacts} contacts staged, ${crm.domains} account domains filled`);
    if ((await ensureMarketingSetup(handle.db)).seeded) console.log('migrate: marketing defaults created');
    if ((await ensureP3Setup(handle.db)).seeded) console.log('migrate: Phase 3 defaults created (tracking off, default scoring model)');
    { const n = (await ensureStarterTemplates(handle.db)).created; if (n) console.log(`migrate: ${n} starter email templates created`); }
    if ((await ensureP5Setup(handle.db)).seeded) console.log('migrate: Phase 5 defaults created (attribution settings, LinkedIn Lead Gen source)');
    if ((await ensureAutomationSetup(handle.db)).seeded) console.log('migrate: automation setup recorded');
    if ((await ensureP4Setup(handle.db)).seeded) console.log('migrate: Phase 4 defaults created (texts off)');
    if ((await ensureP6Setup(handle.db)).seeded) console.log('migrate: Phase 6 defaults created (retention off)');
    // Company-specific one-time steps (src/site), run as the owner and recorded in the audit trail as jobs.
    const owner = email ? await loadActor(handle.db, { email }) : null;
    if (owner) await siteSetup((source) => makeCtx(handle.db, owner, 'Job', source), (m) => console.log(`migrate: ${m}`));
  } finally {
    await handle.close();
  }
}
