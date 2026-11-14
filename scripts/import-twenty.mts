/**
 * One-time Twenty import from Twenty's CSV export directory:
 *   npx tsx scripts/import-twenty.mts <dir> [--pipeline <name>] [--stage-map <file>] [--apply]
 * Defaults: the Sales pipeline and the built-in stage map (a --stage-map file overrides entries of it). Dry run by
 * default; prints the reconciliation report as JSON. Never run against real data in Phase 1; Twenty's API is not called.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import '../src/services';
import { DEFAULT_PIPELINE, fileSource, importTwenty } from '../src/crm/import-twenty';
import { openNeon, openPglite } from '../src/db/client';
import { loadActor } from '../src/domain/access';
import { makeCtx } from '../src/platform/context';

function fail(message: string): never {
  console.error(`import-twenty: ${message}`);
  process.exit(1);
}

if (process.env.VERCEL_ENV) fail(`refusing to run with VERCEL_ENV=${process.env.VERCEL_ENV}; run this from a local machine only.`);

let parsed: ReturnType<typeof parse>;
function parse() {
  return parseArgs({
    allowPositionals: true,
    options: { pipeline: { type: 'string' }, 'stage-map': { type: 'string' }, apply: { type: 'boolean', default: false } },
  });
}
try {
  parsed = parse();
} catch (e) {
  fail(`${(e as Error).message}\nusage: import-twenty <dir> [--pipeline <name>] [--stage-map <file>] [--apply]`);
}
const { values, positionals } = parsed;
const dir = positionals[0];
if (!dir) fail('usage: import-twenty <dir> [--pipeline <name>] [--stage-map <file>] [--apply]');

let stageMap: Record<string, string> | undefined;
if (values['stage-map']) {
  try {
    stageMap = JSON.parse(readFileSync(values['stage-map'], 'utf8')) as Record<string, string>;
  } catch (e) {
    fail(`cannot read the stage map: ${(e as Error).message}`);
  }
}
const email = process.env.OPS_OWNER_EMAIL;
if (!email) fail('OPS_OWNER_EMAIL is required: the import runs as the owner.');

const url = process.env.DATABASE_URL;
const handle = url ? await openNeon(url) : await openPglite(process.env.PGLITE_DIR ?? '.data/pglite');
try {
  const owner = await loadActor(handle.db, { email });
  if (!owner) fail(`no active user has the email ${email}.`);
  const report = await importTwenty(makeCtx(handle.db, owner, 'Job', 'import:twenty'), {
    source: fileSource(dir), stageMap, pipeline: values.pipeline ?? DEFAULT_PIPELINE, dryRun: !values.apply,
  });
  console.log(JSON.stringify(report, null, 2));
  // A plain summary after the JSON, so a person can read the result at a glance.
  console.log(`\n${report.dryRun ? 'Dry run (nothing saved)' : 'Applied'}:`);
  for (const [name, c] of Object.entries(report.objects)) {
    console.log(`  ${name.padEnd(13)} ${c.created} created, ${c.updated} updated, ${c.matchedExisting} matched, ${c.skipped} skipped, ${c.errors.length} errors, of ${c.source} in the export`);
  }
  console.log(`  unresolved references: ${report.unresolved.length}`);
} catch (e) {
  const err = e as { code?: string; message?: string };
  fail(err.code ? `${err.code}: ${err.message}` : String(err.message ?? e));
} finally {
  await handle.close();
}
