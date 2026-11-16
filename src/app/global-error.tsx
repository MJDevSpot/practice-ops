'use client';

/** Last-resort error page: replaces the whole document, so it carries its own minimal styling and needs no app CSS. */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: '#faf7ef', color: '#173a52', fontFamily: 'Arial, Helvetica, sans-serif' }}>
        <main role="alert" style={{ maxWidth: 520, margin: '0 auto', padding: '15vh 16px 0' }}>
          <h1 style={{ fontSize: 28, margin: '0 0 12px' }}>Something went wrong on our side</h1>
          <p style={{ fontSize: 17, lineHeight: 1.5, margin: '0 0 8px' }}>This page could not be shown. Try again, and if it keeps happening send us this reference: <strong>{error.digest ?? 'not available'}</strong>.</p>
          <p style={{ margin: '24px 0 0', display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <button type="button" onClick={() => reset()} style={{ height: 40, padding: '0 16px', fontSize: 15, fontWeight: 700, color: '#fff', background: '#173a52', border: 0, borderRadius: 6, cursor: 'pointer' }}>Try again</button>
            {/* A plain anchor on purpose: the app router may be the thing that failed. */}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a href="/" style={{ display: 'inline-flex', alignItems: 'center', height: 40, padding: '0 16px', fontSize: 15, fontWeight: 700, color: '#173a52', border: '1px solid #173a52', borderRadius: 6, textDecoration: 'none' }}>Go to Home</a>
          </p>
        </main>
      </body>
    </html>
  );
}
