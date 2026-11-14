/**
 * The logic behind POST /api/crm/import-twenty, kept here so it is testable without Next. Multipart: the Twenty export
 * files, `mode` = check | apply, and for apply the `digest` returned by the check plus `acceptErrors`. File contents are
 * data; errors never echo them beyond the row id and message the report already carries.
 */
import { createHash } from 'node:crypto';
import { errorResponse } from '../platform/collab/http';
import { need, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { importTwenty, textSource, TWENTY_FILE_NAMES, type TwentyFiles } from './import-twenty';

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const REQUIRED = ['company.csv', 'person.csv'] as const;

/** SHA-256 over the sorted file names and their raw bytes. Nothing is normalised, so any changed byte changes it. */
export function digestOf(files: Record<string, Uint8Array>): string {
  const h = createHash('sha256');
  for (const name of Object.keys(files).sort()) {
    const bytes = files[name]!;
    h.update(`${name}\0${bytes.byteLength}\0`);
    h.update(bytes);
  }
  return h.digest('hex');
}

/** Reads the uploaded files: only the eight known names, 5 MB in total counted on raw bytes before decoding. */
async function readUploads(form: FormData): Promise<Record<string, Uint8Array>> {
  const picked: File[] = [];
  for (const [, v] of form.entries()) if (typeof v !== 'string') picked.push(v);
  const known = new Set<string>(TWENTY_FILE_NAMES);
  const seen = new Set<string>();
  let total = 0;
  for (const f of picked) {
    if (!known.has(f.name)) throw invalid('One of the files is not part of a Twenty export.', `Upload only: ${TWENTY_FILE_NAMES.join(', ')}.`);
    if (seen.has(f.name)) throw invalid(`${f.name} was uploaded twice.`, 'Pick each file once.');
    seen.add(f.name);
    total += f.size;
    if (total > MAX_UPLOAD_BYTES) throw invalid('The files are larger than 5 MB in total.', 'Upload only the export files, and check the right ones were picked.');
  }
  const out: Record<string, Uint8Array> = {};
  total = 0;
  for (const f of picked) {
    const bytes = new Uint8Array(await f.arrayBuffer());
    total += bytes.byteLength;
    if (total > MAX_UPLOAD_BYTES) throw invalid('The files are larger than 5 MB in total.', 'Upload only the export files, and check the right ones were picked.');
    out[f.name] = bytes;
  }
  for (const name of REQUIRED) {
    if (!out[name]) throw invalid(`${name} is missing.`, 'The export needs at least company.csv and person.csv.');
  }
  return out;
}

/** Decodes as UTF-8, keeping a leading BOM exactly as reading the file from disk does. */
function decode(files: Record<string, Uint8Array>): TwentyFiles {
  const dec = new TextDecoder('utf-8', { ignoreBOM: true });
  return Object.fromEntries(Object.entries(files).map(([n, b]) => [n, dec.decode(b)]));
}

const errorCount = (r: { objects: Record<string, { errors: unknown[] }> }) => Object.values(r.objects).reduce((n, c) => n + c.errors.length, 0);

/**
 * Check (dry run, returns the report and a digest of the files) or apply (recomputes the digest, refuses if it differs or
 * if the check had row errors and `acceptErrors` is not true, then imports in one transaction).
 */
export async function twentyImportResponse(req: Request, getCtx: () => Promise<Ctx>): Promise<Response> {
  try {
    const ctx = await getCtx();
    need(ctx, 'crm.import', 'import from Twenty');
    let form: FormData;
    try { form = await req.formData(); } catch {
      throw invalid('The upload could not be read.', 'Send the Twenty export files as a multipart form.');
    }
    const field = (k: string) => { const v = form.get(k); return typeof v === 'string' ? v : undefined; };
    const mode = field('mode');
    if (mode !== 'check' && mode !== 'apply') throw invalid('The request needs mode "check" or "apply".', 'Send mode=check, or mode=apply with the digest from the check.');
    const raw = await readUploads(form);
    const digest = digestOf(raw);
    const source = textSource(decode(raw));
    const present = TWENTY_FILE_NAMES.filter((n) => raw[n]);
    const files = { present, missing: TWENTY_FILE_NAMES.filter((n) => !raw[n]) };

    if (mode === 'apply') {
      if (field('digest') !== digest) throw new OpsError('CONFLICT', 'The files changed since the check. Check them again.', 'Run the check again, then import.');
      if (field('acceptErrors') !== 'true') {
        const dry = await importTwenty(ctx, { source, dryRun: true });
        const n = errorCount(dry);
        if (n > 0) throw new OpsError('CONFLICT', `The check found ${n} row error${n === 1 ? '' : 's'}. Those rows will not be imported.`, 'Tick the box to import the rest anyway, or fix the export and check again.');
      }
    }
    const report = await importTwenty(ctx, { source, dryRun: mode === 'check' });
    return Response.json({ ok: true, data: { report, digest, files } });
  } catch (e) {
    return errorResponse(e, 'crm/import-twenty');
  }
}
