import '../src/services';
import { migrate, openPglite, type DbHandle } from '../src/db/client';
import { applyPreset, loadActor } from '../src/domain/access';
import { bootstrap } from '../src/domain/seed';
import { ensureCrmSetup } from '../src/crm/grants';
import { makeCtx, type Ctx } from '../src/platform/context';
import { create } from '../src/platform/records';

export interface World { handle: DbHandle; owner: Ctx; as(email: string, channel?: 'Screen' | 'MCP'): Promise<Ctx> }

/** A fresh in-memory Postgres with migrations and first-run setup, fixed at a known date. */
export async function world(now = '2026-11-12T15:00:00Z'): Promise<World> {
  const handle = await openPglite();
  await migrate(handle);
  const boot = await bootstrap(handle.db, { firstName: 'Morgan', email: 'owner@example.test' });
  await ensureCrmSetup(handle.db);
  const at = (c: Ctx): Ctx => ({ ...c, now: new Date(now) });
  const owner = at(makeCtx(handle.db, boot!.actor, 'Screen'));
  return {
    handle, owner,
    async as(email, channel = 'Screen') {
      const actor = await loadActor(handle.db, { email });
      if (!actor) throw new Error(`no user ${email}`);
      return at(makeCtx(handle.db, actor, channel, channel === 'MCP' ? 'vitest-client' : undefined));
    },
  };
}

export async function addUser(w: World, firstName: string, preset: string) {
  const email = `${firstName.toLowerCase()}@example.test`;
  const user = await create(w.owner, 'User', { FirstName: firstName, Email: email, UserType: 'Contractor' });
  await applyPreset(w.owner, user.Id, preset);
  return { user, ctx: await w.as(email) };
}
