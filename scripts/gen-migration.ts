/**
 * Writes a frozen migration from the object registry.
 *   npx tsx scripts/gen-migration.ts 0101_platform_objects --objects Job,CustomField --columns Account.Custom,Contact.Custom
 * Refuses to overwrite: a migration is frozen once written. Add it to MIGRATIONS in src/db/client.ts by hand.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { addColumnsDdl, generateDdl } from '../src/db/ddl';
import { OBJECTS } from '../src/platform/objects';

const [id, ...rest] = process.argv.slice(2);
const arg = (flag: string) => { const i = rest.indexOf(flag); return i >= 0 ? (rest[i + 1] ?? '').split(',').filter(Boolean) : []; };
if (!id || !/^\d{4}_[a-z0-9_]+$/.test(id)) throw new Error('usage: gen-migration <id> [--objects A,B] [--columns Obj.Field,...]');
const target = `src/db/migrations/${id}.ts`;
if (existsSync(target)) throw new Error(`${target} exists and is frozen; write a new migration instead.`);
const parts = [generateDdl(arg('--objects').map((n) => OBJECTS[n] ?? (() => { throw new Error(`unknown object ${n}`); })()))];
const byObject = new Map<string, string[]>();
for (const c of arg('--columns')) { const [o, f] = c.split('.'); byObject.set(o!, [...(byObject.get(o!) ?? []), f!]); }
for (const [o, fields] of byObject) parts.push(addColumnsDdl(OBJECTS[o]!, fields));
const constName = `sql${id.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())}`;
writeFileSync(target, `/** Generated from the object registry by scripts/gen-migration.ts, then frozen. */\nexport const ${constName} = \`\n${parts.filter(Boolean).join('\n')}\n\`;\n`);
console.log(`wrote ${target} (${constName})`);
