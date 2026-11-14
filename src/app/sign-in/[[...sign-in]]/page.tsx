import { SignIn } from '@clerk/nextjs';
import { notFound } from 'next/navigation';
import { CLERK_ENABLED } from '@/auth/session';
import { SITE } from '@/site/config';
import { SiteLogo } from '@/site/logo';

export const metadata = { title: 'Sign in' };

export default function SignInPage() {
  if (!CLERK_ENABLED) notFound();
  return (
    <main className="grid min-h-dvh lg:grid-cols-[1fr_1.1fr]">
      <section className="hidden flex-col justify-between bg-navy p-12 text-white lg:flex">
        <SiteLogo tone="light" width={150} priority />
        <div>
          <h1 className="max-w-md text-[40px] leading-[1.1]">{SITE.tagline}</h1>
          <p className="mt-4 max-w-md text-[18px] text-white/75">Practice Ops keeps contracts, projects, time and the monthly close in one place, for people and for the agents that work alongside them.</p>
        </div>
        <p className="text-[14px] text-white/60">Access is by invitation.</p>
      </section>
      <section className="flex flex-col items-center justify-center gap-8 p-6">
        <SiteLogo tone="dark" width={120} className="logo-dark lg:hidden" />
        <SignIn appearance={{ variables: { colorPrimary: '#173A52', borderRadius: '8px', fontFamily: 'inherit' } }} />
      </section>
    </main>
  );
}
