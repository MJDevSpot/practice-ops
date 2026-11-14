import '@fontsource-variable/overpass';
import '@fontsource-variable/source-sans-3';
import './globals.css';
import { ClerkProvider } from '@clerk/nextjs';
import type { Metadata, Viewport } from 'next';

export const metadata: Metadata = { title: { default: 'Practice Ops', template: '%s · Practice Ops' }, robots: { index: false, follow: false } };
export const viewport: Viewport = { themeColor: '#173A52', width: 'device-width', initialScale: 1 };

/** Runs before paint so a saved theme never flashes. No saved choice means: follow the device. */
const THEME_SCRIPT = `try{var t=localStorage.getItem('ops-theme');if(t==='dark'||t==='light')document.documentElement.dataset.theme=t}catch(e){}`;

const clerk = !!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const page = (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} /></head>
      <body>{children}</body>
    </html>
  );
  return clerk ? <ClerkProvider signInUrl="/sign-in" afterSignOutUrl="/sign-in">{page}</ClerkProvider> : page;
}
