import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { loadActor, revokePermission } from '../src/domain/access';
import { ensureOwnerGrants } from '../src/domain/seed';
import { ALL_PERMISSIONS } from '../src/platform/permissions';
import { world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });

describe('ensureOwnerGrants', () => {
  it('gives every active Owner every permission at scope All, idempotently and audited on channel Job', async () => {
    const ownerId = w.owner.actor.userId;
    await revokePermission(w.owner, { user: ownerId, permission: 'admin.manageApiKeys' });
    await w.handle.db.execute(sql`update "permission_grant" set "scope" = 'Assigned' where "user_id" = ${ownerId} and "permission" = 'time.viewAll'`);
    expect((await loadActor(w.handle.db, { userId: ownerId }))!.grants.has('admin.manageApiKeys')).toBe(false);

    expect(await ensureOwnerGrants(w.handle.db)).toEqual({ granted: 1, widened: 1 });
    const actor = (await loadActor(w.handle.db, { userId: ownerId }))!;
    expect(ALL_PERMISSIONS.every((p) => actor.grants.get(p) === 'All')).toBe(true);
    expect(await ensureOwnerGrants(w.handle.db)).toEqual({ granted: 0, widened: 0 });

    const log = await rows<{ channel: string; client_name: string }>(w.handle.db, sql`select "channel", "client_name" from "audit_event"
      where "object_type" = 'PermissionGrant' and "client_name" = 'ensure-owner-grants'`);
    expect(log).toHaveLength(2);
    expect(log.every((r) => r.channel === 'Job')).toBe(true);
  });
});
