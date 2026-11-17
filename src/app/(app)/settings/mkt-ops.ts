/** Marketing settings operations that take a ctx (so tests can call them directly); mkt-actions.ts wraps them for the screen. */
import { marketing, OpsError, records, today, type Ctx } from '@/services';

type Row = Record<string, unknown>;
type Resolver = NonNullable<Parameters<typeof marketing.domains.verifySendingDomain>[2]>['resolve'];

const bad = (message: string, hint?: string) => new OpsError('VALIDATION', message, hint);

/** Server-side only: whether SES can send. The screen gets the answer as a prop, never the environment. */
export function sesStatus(env: Record<string, string | undefined> = process.env): { configured: boolean; missing: string[] } {
  const missing: string[] = [];
  if (env.MKT_EMAIL_PROVIDER !== 'ses') missing.push('MKT_EMAIL_PROVIDER=ses');
  for (const k of ['AWS_SES_ACCESS_KEY_ID', 'AWS_SES_SECRET_ACCESS_KEY']) if (!(env[k] ?? '').trim()) missing.push(k);
  return { configured: missing.length === 0, missing };
}

export const addDomainOp = (ctx: Ctx, input: { name: string; purpose: 'Sending' | 'Links' }) => marketing.domains.addSendingDomain(ctx, input);

export const checkDnsOp = (ctx: Ctx, id: string, opts: { resolve?: Resolver; now?: Date } = {}) => marketing.domains.verifySendingDomain(ctx, id, opts);

/** Starts the warm-up and returns the domain with today's sending limit (null = no limit). */
export async function startWarmupOp(ctx: Ctx, id: string, startOn: string): Promise<{ domain: Row; limitToday: number | null }> {
  const domain = await marketing.domains.startWarmup(ctx, id, startOn);
  return { domain, limitToday: marketing.domains.warmupLimit(domain, today(ctx)) };
}

export interface SubscriptionTypeInput { id?: string; name: string; publicLabel: string; description?: string | null; defaultState: 'Subscribed' | 'NotSubscribed'; isActive?: boolean; sortOrder?: number }

export async function saveSubscriptionTypeOp(ctx: Ctx, i: SubscriptionTypeInput): Promise<Row> {
  const values = {
    Name: String(i.name ?? '').trim(), PublicLabel: String(i.publicLabel ?? '').trim(), Description: i.description ?? null,
    DefaultState: i.defaultState, ...(i.isActive !== undefined && { IsActive: i.isActive }), ...(i.sortOrder !== undefined && { SortOrder: Math.trunc(Number(i.sortOrder)) }),
  };
  if (i.id) return records.update(ctx, 'SubscriptionType', i.id, values);
  return records.create(ctx, 'SubscriptionType', values);
}

export interface SettingsInput {
  frequencyCapCount: number; frequencyCapDays: number; unengagedSends: number; softBounceLimit: number;
  quietStart: string; quietEnd: string; defaultTimeZone: string; seedList: string; agentSendThreshold: number; aiModel: string;
  pauseComplaintPermille: number; pauseHardBouncePercent: number; pauseMinSample: number;
}

/** "21:30" to minutes after midnight. */
export function minutesOf(t: string, label: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t ?? '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw bad(`${label} must be a time like 20:00.`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export async function saveSettingsOp(ctx: Ctx, i: SettingsInput): Promise<Row> {
  const whole = (v: unknown, label: string, min: number, max = 1_000_000) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw bad(`${label} must be a whole number from ${min} to ${max}.`);
    return n;
  };
  const seeds = String(i.seedList ?? '').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  for (const s of seeds) if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) throw bad(`"${s}" is not an email address.`, 'Put one address per line in the seed list.');
  const zone = String(i.defaultTimeZone ?? '').trim();
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch { throw bad(`"${zone}" is not a time zone.`, 'Use a name like America/Chicago.'); }
  const model = String(i.aiModel ?? '').trim();
  if (!model) throw bad('Name an AI model.');
  const values = {
    FrequencyCapCount: whole(i.frequencyCapCount, 'The frequency cap', 1, 1000), FrequencyCapDays: whole(i.frequencyCapDays, 'The cap window in days', 1, 365),
    UnengagedSends: whole(i.unengagedSends, 'Unengaged sends', 1, 1000), SoftBounceLimit: whole(i.softBounceLimit, 'The soft bounce limit', 1, 100),
    QuietStartMinute: minutesOf(i.quietStart, 'Quiet hours start'), QuietEndMinute: minutesOf(i.quietEnd, 'Quiet hours end'),
    DefaultTimeZone: zone, SeedList: seeds, AgentSendThreshold: whole(i.agentSendThreshold, 'The agent send threshold', 0), AiModel: model,
    PauseComplaintPermille: whole(i.pauseComplaintPermille, 'The complaint pause threshold', 1, 1000), PauseHardBouncePercent: whole(i.pauseHardBouncePercent, 'The hard bounce pause threshold', 1, 100),
    PauseMinSample: whole(i.pauseMinSample, 'The minimum sample', 1),
  };
  const row = await marketing.settingsRow(ctx);
  return records.update(ctx, 'MarketingSettings', row.Id as string, values);
}

export async function healthOp(ctx: Ctx, domainId: string, days = 30): Promise<Row[]> {
  const rows = await marketing.reports.senderHealth(ctx, { domainId, days });
  return [...rows].sort((a, b) => String(a.Day).localeCompare(String(b.Day)));
}
