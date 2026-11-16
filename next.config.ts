import type { NextConfig } from 'next';

const dev = process.env.NODE_ENV !== 'production';

// Clerk's Frontend API (custom domain), its user images and Cloudflare Turnstile, which Clerk uses for bot protection.
// Development Clerk instances live on *.clerk.accounts.dev. Fonts are bundled by @fontsource-variable and served from 'self'.
const CLERK = ['https://clerk.example.com', ...(dev ? ['https://*.clerk.accounts.dev'] : [])];
const TURNSTILE = 'https://challenges.cloudflare.com';

const csp = [
  "default-src 'self'",
  // Next.js inlines its bootstrap scripts without a nonce, so 'unsafe-inline' is required; React refresh needs eval in development.
  `script-src 'self' 'unsafe-inline' ${dev ? "'unsafe-eval' " : ''}${[...CLERK, TURNSTILE].join(' ')}`,
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  `img-src 'self' data: blob: https://img.clerk.com`,
  `connect-src 'self' ${[...CLERK, 'https://clerk-telemetry.com'].join(' ')}`,
  `frame-src 'self' ${TURNSTILE}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  // Server actions redirect to Google's consent screen when a mailbox is connected.
  "form-action 'self' https://accounts.google.com",
  "frame-ancestors 'none'",
  ...(dev ? [] : ['upgrade-insecure-requests']),
].join('; ');

/**
 * The CSP ships report-only: it could not be exercised against a real Clerk sign-in in a browser before release.
 * Once the browser console shows no violations on sign-in, the staff screens and the portal, rename the header to
 * Content-Security-Policy (docs/runbook.md, "Security headers").
 */
const securityHeaders = [
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  { key: 'Content-Security-Policy-Report-Only', value: csp },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ['@electric-sql/pglite'],
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
