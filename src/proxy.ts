import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';
import { NextResponse, type NextRequest } from 'next/server';
import { databasePolicy } from './db/policy';

const hasClerk = !!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY && !!process.env.CLERK_SECRET_KEY;

// These authenticate themselves: /mcp with an OAuth bearer token, /api/v1 with an API key, /api/cron with CRON_SECRET.
// The well-known routes are public metadata by definition; /p/ is the public surface (src/public/route.ts).
const isPublic = createRouteMatcher(['/sign-in(.*)', '/mcp', '/.well-known/(.*)', '/api/health', '/api/v1/(.*)', '/api/cron/(.*)', '/p/(.*)']);

const withClerk = clerkMiddleware(async (auth, req) => {
  if (!isPublic(req)) await auth.protect();
});

/** Without Clerk, development runs as the seeded owner. Production without Clerk serves nothing but the health check. */
function withoutClerk(req: NextRequest) {
  const path = req.nextUrl.pathname;
  if (process.env.NODE_ENV === 'production' && !path.startsWith('/api/health') && path !== '/p/health') {
    return new NextResponse('Practice Ops is not configured for sign-in yet.', { status: 503 });
  }
  return NextResponse.next();
}

/**
 * A preview deployment without its own database answers 503 everywhere except /api/health, which explains why;
 * nothing reaches code that could open the shared production database.
 */
export default function proxy(req: NextRequest, ev: Parameters<typeof withClerk>[1]) {
  const policy = databasePolicy();
  if (!policy.allowed && !req.nextUrl.pathname.startsWith('/api/health')) {
    return new NextResponse(`Practice Ops is not available on this deployment (${policy.reason}).`, { status: 503 });
  }
  // The client portal lives on its own host so a staff session and a client session never share a page.
  // On that host nothing but the portal exists; on every other host the portal does not exist.
  const portalHost = process.env.OPS_PORTAL_HOST;
  if (portalHost) {
    const host = (req.headers.get('host') ?? '').split(':')[0];
    const path = req.nextUrl.pathname;
    if (host === portalHost) {
      if (path === '/') return NextResponse.redirect(new URL('/portal', req.url));
      if (!path.startsWith('/portal') && !path.startsWith('/sign-in') && !path.startsWith('/api/health')) return new NextResponse('Not found', { status: 404 });
    } else if (path.startsWith('/portal')) {
      return new NextResponse('Not found', { status: 404 });
    }
  }
  // The marketing links host (go.example.com) serves only the public surface: links, unsubscribe, preferences, webhooks.
  const linksHost = process.env.OPS_LINKS_HOST;
  if (linksHost && (req.headers.get('host') ?? '').split(':')[0] === linksHost && !req.nextUrl.pathname.startsWith('/p/')) {
    return new NextResponse('Not found', { status: 404 });
  }
  return hasClerk ? withClerk(req, ev) : withoutClerk(req);
}

export const config = {
  matcher: ['/((?!_next|brand/|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico)).*)', '/(api|trpc)(.*)'],
};
