import 'server-only';
import { auth, clerkClient } from '@clerk/nextjs/server';
import { cookies } from 'next/headers';
import { cache } from 'react';
import { portalIdentity, type PortalCtx } from '../portal/service';
import { database, OpsError } from '../services';
import { CLERK_ENABLED, DEV_AUTH } from './session';

const noAccess = () => new OpsError('UNAUTHENTICATED', 'This sign-in does not have access to the client portal.',
  'Ask your Example Co contact to give this email address access, then sign in again.');

/**
 * The signed-in client contact. It never returns a staff context: a Example Co user who is not also a client contact with
 * portal access is refused here, and a client contact is refused by the staff session. Outside production, with no
 * Clerk keys, the ops_dev_contact cookie names a contact email so the portal can be tried locally.
 */
export const portalCtx = cache(async (): Promise<PortalCtx> => {
  const { db } = await database();
  if (CLERK_ENABLED) {
    const { userId } = await auth();
    if (!userId) throw new OpsError('UNAUTHENTICATED', 'Sign in to continue.');
    const known = await portalIdentity(db, { clerkUserId: userId });
    if (known) return known;
    const user = await (await clerkClient()).users.getUser(userId);
    const verifiedEmails = user.emailAddresses.filter((e) => e.verification?.status === 'verified').map((e) => e.emailAddress);
    const linked = await portalIdentity(db, { clerkUserId: userId, verifiedEmails });
    if (linked) return linked;
    throw noAccess();
  }
  if (!DEV_AUTH) throw new Error('Clerk sign-in is not configured. The portal refuses to run unauthenticated in production.');
  const email = (await cookies()).get('ops_dev_contact')?.value;
  const dev = email ? await portalIdentity(db, { verifiedEmails: [email] }) : null;
  if (!dev) throw noAccess();
  return dev;
});
