'use client';

import { Command } from 'cmdk';
import { Building2, ChartLine, Handshake, Clock, CornerDownLeft, FileText, FolderKanban, House, Mail, Monitor, Moon, Play, Receipt, Search, Settings, Square, SquareKanban, Sun, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from 'react';
import { logTimeAction, restoreAction, startTimerAction, stopTimerAction, viewAsAction, type PaletteData, type Result } from '@/app/actions';
import { fmtHours, parseDuration } from '@/platform/money';
import { SiteLogo } from '@/site/logo';
import { PaletteProvider } from './palette-data';
import { Button, cx } from './ui';

// ── Theme: follow the device, or a saved choice ────────────────────────────────────────────────────
const THEMES = [['auto', 'Match device', Monitor], ['light', 'Light', Sun], ['dark', 'Dark', Moon]] as const;
type Theme = (typeof THEMES)[number][0];
const themeListeners = new Set<() => void>();
const readTheme = (): Theme => { try { const t = localStorage.getItem('ops-theme'); return t === 'dark' || t === 'light' ? t : 'auto'; } catch { return 'auto'; } };
function setTheme(t: Theme) {
  try { if (t === 'auto') localStorage.removeItem('ops-theme'); else localStorage.setItem('ops-theme', t); } catch { /* private window: the choice lasts for this page */ }
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  themeListeners.forEach((l) => l());
}
const subscribeTheme = (l: () => void) => { themeListeners.add(l); return () => { themeListeners.delete(l); }; };

/** Light, dark or match device. `page` draws it with theme tokens for use outside the navy sidebar, with text labels. */
export function ThemeToggle({ tone = 'sidebar' }: { tone?: 'sidebar' | 'page' }) {
  const theme = useSyncExternalStore(subscribeTheme, readTheme, () => 'auto' as Theme);
  if (tone === 'page') {
    return (
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Theme">
        {THEMES.map(([value, label, Icon]) => (
          <button key={value} type="button" role="radio" aria-checked={theme === value} onClick={() => setTheme(value)}
            className={cx('flex h-10 items-center gap-2 rounded-md border px-3.5 text-[15px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink',
              theme === value ? 'border-ink bg-surface text-ink ring-1 ring-ink' : 'border-rule bg-surface text-ink-soft hover:border-ink/40 hover:text-ink')}>
            <Icon className="size-4" aria-hidden />{label}
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="mt-3 flex gap-1" role="radiogroup" aria-label="Theme">
      {THEMES.map(([value, label, Icon]) => (
        <button key={value} type="button" role="radio" aria-checked={theme === value} aria-label={label} title={label} onClick={() => setTheme(value)}
          className={cx('flex h-7 w-9 items-center justify-center rounded transition-colors', theme === value ? 'bg-[#fff]/[0.16] text-white' : 'text-white/60 hover:bg-[#fff]/[0.08] hover:text-white')}>
          <Icon className="size-4" aria-hidden />
        </button>
      ))}
    </div>
  );
}

// ── Toasts ─────────────────────────────────────────────────────────────────────────────────────────
interface Toast { id: number; title: string; body?: string; tone?: 'error'; action?: { label: string; run: () => void } }
const ToastCtx = createContext<(t: Omit<Toast, 'id'>) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

/** Reports a server action's outcome: what happened, and what to do next when it failed. */
export function useAct() {
  const toast = useToast();
  return useCallback(async <T,>(p: Promise<Result<T>>, success?: string | ((d: T) => Omit<Toast, 'id'>)): Promise<T | null> => {
    const r = await p;
    if (!r.ok) { toast({ tone: 'error', title: r.error.message, body: r.error.hint }); return null; }
    if (success) toast(typeof success === 'string' ? { title: success } : success(r.data));
    return r.data;
  }, [toast]);
}

/** Pages that use the whole width instead of the 1180px column (side padding stays). A page opts out by listing its path here. */
const FULL_WIDTH = ['/crm/pipeline', '/board'];
/** Record pages with three columns (details, timeline, related) get a wider column than a plain list or form. */
const WIDE = ['/accounts/', '/crm/contacts/', '/crm/deals/'];

const NAV = [
  { href: '/', label: 'Home', icon: House }, { href: '/time', label: 'Time', icon: Clock }, { href: '/board', label: 'Board', icon: SquareKanban },
  { href: '/projects', label: 'Projects', icon: FolderKanban }, { href: '/contracts', label: 'Contracts', icon: FileText }, { href: '/accounts', label: 'Accounts', icon: Building2 },
  { href: '/crm', label: 'CRM', icon: Handshake }, { href: '/marketing', label: 'Marketing', icon: Mail },
  { href: '/expenses', label: 'Expenses', icon: Receipt },
  { href: '/financials', label: 'Financials', icon: ChartLine }, { href: '/settings', label: 'Settings', icon: Settings },
];

export interface ShellProps {
  user: { name: string; email: string };
  period: { name: string; status: string };
  timer: { ProjectName: string; TaskName: string | null; StartedAt: string } | null;
  data: PaletteData;
  devUsers: { Email: string; Name: string }[] | null;
  signOut?: React.ReactNode;
  children: React.ReactNode;
}

export function Shell({ user, period, timer, data, devUsers, signOut, children }: ShellProps) {
  const path = usePathname();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [open, setOpen] = useState(false);
  const push = useCallback((t: Omit<Toast, 'id'>) => {
    const id = Date.now() + Math.random();
    setToasts((ts) => [...ts.slice(-2), { ...t, id }]);
    setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== id)), t.tone === 'error' ? 9000 : 5000);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen((o) => !o); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const active = (href: string) => (href === '/' ? path === '/' : path.startsWith(href));
  const monthName = new Date(`${period.name}-15T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });

  const card = (t: Toast) => (
    <div key={t.id} className={cx('pointer-events-auto flex animate-rise items-start gap-3 rounded-lg border bg-surface p-3.5 shadow-pop', t.tone === 'error' ? 'border-signal/40' : 'border-rule')}>
      <div className="min-w-0 flex-1">
        <div className={cx('text-[15px] font-semibold', t.tone === 'error' && 'text-signal')}>{t.title}</div>
        {t.body && <div className="mt-0.5 text-[14px] text-ink-soft">{t.body}</div>}
      </div>
      {t.action && <Button size="sm" onClick={() => { t.action!.run(); setToasts((ts) => ts.filter((x) => x.id !== t.id)); }}>{t.action.label}</Button>}
      <button aria-label="Dismiss" className="text-ink-soft hover:text-ink" onClick={() => setToasts((ts) => ts.filter((x) => x.id !== t.id))}><X className="size-4" /></button>
    </div>
  );

  return (
    <ToastCtx.Provider value={push}>
      <PaletteProvider value={data}>
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2">Skip to content</a>
      <div className="flex min-h-dvh">
        <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col bg-rail text-white md:flex">
          <Link href="/" className="block px-6 pb-5 pt-7" aria-label="Practice Ops home">
            <SiteLogo tone="light" width={132} priority />
            <span className="mt-2 block text-[12px] font-semibold uppercase tracking-[0.2em] text-white/70">Ops</span>
          </Link>
          <nav className="flex-1 space-y-0.5 px-3" aria-label="Main">
            {NAV.map((n) => (
              <Link key={n.href} href={n.href} aria-current={active(n.href) ? 'page' : undefined}
                className={cx('group relative flex h-10 items-center gap-3 rounded-md px-3 text-[15px] font-semibold transition-colors', active(n.href) ? 'bg-[#fff]/[0.12] text-white' : 'text-white/75 hover:bg-[#fff]/[0.07] hover:text-white')}>
                {active(n.href) && <span className="absolute -left-3 h-5 w-1 rounded-r bg-sky" aria-hidden />}
                <n.icon className="size-[18px]" aria-hidden />
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="border-t border-white/10 px-6 py-4 text-[13px]">
            <div className="text-white/60">{monthName} is</div>
            <div className="font-semibold">{period.status.toLowerCase()}</div>
            <div className="mt-3 truncate font-semibold">{user.name}</div>
            {signOut}
            <ThemeToggle />
            {devUsers && (
              <label className="mt-2 block text-white/60">
                View as (dev)
                <select className="mt-1 block w-full rounded bg-navy-deep px-2 py-1 text-white" value={user.email} onChange={(e) => { void viewAsAction(e.target.value).then(() => location.reload()); }}>
                  {devUsers.map((u) => <option key={u.Email} value={u.Email}>{u.Name}</option>)}
                </select>
              </label>
            )}
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-rule bg-cloud/90 px-4 backdrop-blur md:px-10">
            <SiteLogo tone="dark" width={84} className="logo-dark md:hidden" />
            <button onClick={() => setOpen(true)} className="flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-md border border-rule bg-surface px-3 text-left text-[15px] text-ink-soft shadow-card transition-colors hover:border-ink/40 md:max-w-md">
              <Search className="size-4 shrink-0" aria-hidden />
              <span className="truncate">Search, or log time: “1.5h onboarding build”</span>
              <kbd className="ml-auto hidden rounded border border-rule bg-cloud px-1.5 text-[12px] font-semibold md:block">Ctrl K</kbd>
            </button>
            <div className="ml-auto"><TimerChip timer={timer} data={data} /></div>
          </div>
          <main id="main" className={cx('mx-auto w-full flex-1 px-4 pb-24 pt-8 md:px-10 md:pb-16', !FULL_WIDTH.some((p) => path === p || path.startsWith(`${p}/`)) && (WIDE.some((p) => path.startsWith(p)) ? 'max-w-[1480px]' : 'max-w-[1180px]'))}>{children}</main>
        </div>
      </div>

      <nav className="fixed inset-x-0 bottom-0 z-30 flex border-t border-rule bg-surface md:hidden" aria-label="Main">
        {NAV.filter((n) => ['/', '/time', '/board', '/projects', '/settings'].includes(n.href)).map((n) => (
          <Link key={n.href} href={n.href} aria-current={active(n.href) ? 'page' : undefined}
            className={cx('flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px] font-semibold', active(n.href) ? 'text-ink underline decoration-2 underline-offset-4' : 'text-ink-soft')}>
            <n.icon className="size-5" aria-hidden />{n.label}
          </Link>
        ))}
      </nav>

      {open && <Palette open={open} setOpen={setOpen} data={data} />}
      <div className="pointer-events-none fixed bottom-20 right-4 z-50 flex w-[min(380px,calc(100vw-2rem))] flex-col gap-2 md:bottom-6 md:right-6">
        <div role="status" aria-live="polite" className="flex flex-col gap-2">{toasts.filter((t) => t.tone !== 'error').map(card)}</div>
        <div role="alert" aria-live="assertive" className="flex flex-col gap-2">{toasts.filter((t) => t.tone === 'error').map(card)}</div>
      </div>
      </PaletteProvider>
    </ToastCtx.Provider>
  );
}

// ── Timer ──────────────────────────────────────────────────────────────────────────────────────────
function TimerChip({ timer, data }: Pick<ShellProps, 'timer' | 'data'>) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [picking, setPicking] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!timer) return;
    const i = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(i);
  }, [timer]);
  if (timer) {
    const secs = Math.max(0, Math.floor((now - Date.parse(timer.StartedAt)) / 1000));
    const clock = `${Math.floor(secs / 3600)}:${String(Math.floor(secs / 60) % 60).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`;
    return (
      <div className="flex h-9 items-center gap-2.5 rounded-md bg-navy pl-3 pr-1 text-white shadow-card">
        <span className="relative flex size-2" aria-hidden><span className="absolute inline-flex size-full animate-ping rounded-full bg-sky opacity-70" /><span className="relative inline-flex size-2 rounded-full bg-sky" /></span>
        <span className="hidden max-w-40 truncate text-[14px] font-semibold sm:block">{timer.TaskName ?? timer.ProjectName}</span>
        <span className="num text-[15px] font-semibold" aria-label="Timer running">{clock}</span>
        <button disabled={pending} onClick={() => start(async () => { await act(stopTimerAction(), (d) => ({ title: `Logged ${fmtHours(d.entry?.DurationMinutes)} to ${timer.ProjectName}` })); })}
          className="flex h-7 items-center gap-1.5 rounded bg-[#fff]/15 px-2.5 text-[13px] font-semibold hover:bg-[#fff]/25"><Square className="size-3 fill-current" aria-hidden />Stop</button>
      </div>
    );
  }
  return (
    <div className="relative">
      <Button size="sm" className="h-9" onClick={() => setPicking((p) => !p)} aria-expanded={picking}><Play className="size-3.5 fill-current" aria-hidden />Start timer</Button>
      {picking && (
        <form className="absolute right-0 top-11 z-30 w-72 animate-rise rounded-xl border border-rule bg-surface p-4 shadow-pop"
          action={(fd) => start(async () => { if (await act(startTimerAction({ project: String(fd.get('project')), category: String(fd.get('category') || '') || undefined }))) setPicking(false); })}>
          <label className="label" htmlFor="tp">Project</label>
          <select id="tp" name="project" className="field mb-3" required autoFocus>{data.projects.map((p) => <option key={p.Id} value={p.Id}>{p.Name}</option>)}</select>
          <label className="label" htmlFor="tc">Category</label>
          <select id="tc" name="category" className="field mb-4">{data.categories.map((c) => <option key={c.Id} value={c.Id}>{c.Name}</option>)}</select>
          <Button variant="primary" className="w-full" disabled={pending}>Start</Button>
        </form>
      )}
    </div>
  );
}

// ── Command palette: navigation and quick time entry ───────────────────────────────────────────────
function Palette({ open, setOpen, data }: { open: boolean; setOpen: (o: boolean) => void; data: PaletteData }) {
  const router = useRouter();
  const act = useAct();
  const [q, setQ] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const go = (href: string) => { setOpen(false); router.push(href); };

  // "1.5h onboarding build: note" → duration, then words that pick the project and the category.
  const quick = useMemo(() => {
    const [head, ...noteParts] = q.split(':');
    const m = /^\s*(\d+(?:[.:]\d+)?\s*(?:h|hr|hrs|hours?|m|min|mins)?)\s+(.+)$/i.exec(head ?? '');
    const minutes = m ? parseDuration(m[1]!.replace(/\s+/g, '')) : null;
    if (!m || !minutes) return null;
    const words = m[2]!.toLowerCase().split(/\s+/).filter(Boolean);
    const category = data.categories.find((c) => words.some((w) => w.length > 2 && c.Name.toLowerCase().startsWith(w)));
    const rest = words.filter((w) => !category || !category.Name.toLowerCase().startsWith(w));
    const projects = data.projects.filter((p) => rest.length > 0 && rest.every((w) => p.Name.toLowerCase().includes(w))).slice(0, 4);
    return { minutes, category, projects, note: noteParts.join(':').trim() || undefined };
  }, [q, data]);

  const match = (name: string) => !q || name.toLowerCase().includes(q.toLowerCase());
  const item = 'flex cursor-pointer items-center gap-3 rounded-md px-3 py-2.5 text-[15px] data-[selected=true]:bg-navy data-[selected=true]:text-white';
  const group = '[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:text-[12px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wider [&_[cmdk-group-heading]]:text-ink-soft';

  return (
    <Command.Dialog open={open} onOpenChange={setOpen} shouldFilter={false} label="Search and quick entry"
      overlayClassName="fixed inset-0 z-40 bg-navy-deep/40 backdrop-blur-[2px] animate-fade"
      contentClassName="fixed left-1/2 top-[14vh] z-50 w-[min(620px,calc(100vw-2rem))] -translate-x-1/2 animate-rise overflow-hidden rounded-xl border border-rule bg-surface shadow-pop">
      <div className="flex items-center gap-3 border-b border-rule px-4">
        <Search className="size-[18px] text-ink-soft" aria-hidden />
        <Command.Input ref={inputRef} aria-label="Search or log time" value={q} onValueChange={setQ} placeholder="Go to a page or record, or type a duration to log time" className="h-14 flex-1 bg-transparent text-[17px] outline-none placeholder:text-ink-soft/70" />
        <kbd className="rounded border border-rule bg-cloud px-1.5 text-[12px] font-semibold text-ink-soft">Esc</kbd>
      </div>
      <Command.List className="max-h-[52vh] overflow-y-auto p-2">
        <Command.Empty className="px-3 py-8 text-center text-[15px] text-ink-soft">Nothing matches. Try a project name, or “45m admin”.</Command.Empty>
        {quick && (
          <Command.Group heading="Log time" className={group}>
            {quick.projects.length === 0 && <div className="px-3 py-2 text-[14px] text-ink-soft">{fmtHours(quick.minutes)} to which project? Keep typing its name.</div>}
            {quick.projects.map((p) => (
              <Command.Item key={p.Id} value={`log-${p.Id}`} className={item} onSelect={() => {
                setOpen(false);
                if (!quick.category) return router.push(`/time?project=${p.Id}&duration=${quick.minutes}`);
                void act(logTimeAction({ project: p.Id, minutes: quick.minutes, category: quick.category.Id, description: quick.note }), (d) => ({
                  title: `Logged ${fmtHours(quick.minutes)} to ${p.Name}`, body: d.warnings[0] ?? quick.category!.Name,
                  action: { label: 'Undo', run: () => void import('@/app/actions').then((a) => a.deleteTimeAction(d.entry.Id)) },
                }));
              }}>
                <Clock className="size-4" aria-hidden />
                <span className="num font-semibold">{fmtHours(quick.minutes)}</span>
                <span className="truncate">to {p.Name}</span>
                <span className="ml-auto flex items-center gap-2 text-[13px] opacity-70">{quick.category?.Name ?? 'pick a category'}<CornerDownLeft className="size-3.5" aria-hidden /></span>
              </Command.Item>
            ))}
          </Command.Group>
        )}
        {!quick && (
          <>
            <Command.Group heading="Go to" className={group}>
              {NAV.filter((n) => match(n.label)).map((n) => <Command.Item key={n.href} value={`nav-${n.href}`} className={item} onSelect={() => go(n.href)}><n.icon className="size-4" aria-hidden />{n.label}</Command.Item>)}
            </Command.Group>
            {([['Projects', data.projects, '/projects', FolderKanban], ['Contracts', data.contracts, '/contracts', FileText], ['Accounts', data.accounts, '/accounts', Building2]] as const).map(([heading, list, base, Icon]) => {
              const hits = list.filter((r) => match(r.Name)).slice(0, q ? 6 : 3);
              return hits.length ? (
                <Command.Group key={heading} heading={heading} className={group}>
                  {hits.map((r) => <Command.Item key={r.Id} value={r.Id} className={item} onSelect={() => go(`${base}/${r.Id}`)}><Icon className="size-4" aria-hidden /><span className="truncate">{r.Name}</span></Command.Item>)}
                </Command.Group>
              ) : null;
            })}
          </>
        )}
      </Command.List>
    </Command.Dialog>
  );
}

export { restoreAction };
