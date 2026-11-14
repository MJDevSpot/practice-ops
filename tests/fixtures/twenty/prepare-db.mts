/** Test helper: migrates and seeds the PGlite at PGLITE_DIR with the owner and the default Sales pipeline, in its own process. */
import '../../../src/services';
import { ensureCrmSetup } from '../../../src/crm/grants';
import { migrate, openPglite } from '../../../src/db/client';
import { bootstrap } from '../../../src/domain/seed';

const email = process.env.OPS_OWNER_EMAIL!;
const h = await openPglite(process.env.PGLITE_DIR!);
try {
  await migrate(h);
  await bootstrap(h.db, { firstName: 'Morgan', email });
  await ensureCrmSetup(h.db);
} finally {
  await h.close();
}
