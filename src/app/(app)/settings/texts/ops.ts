import { need } from '../../../../platform/context';
import { invalid } from '../../../../platform/errors';
import { marketing, records, type Ctx } from '../../../../services';

/**
 * What the Texts settings section does, with the caller's context passed in. Seeing it needs marketing.view; changing anything
 * needs marketing.configure, and the services check that again. Registration status goes through the one service that records who confirmed it.
 */
type Row = Record<string, unknown>;

export interface TextSettingsInput {
  enabled?: boolean; senderNumber?: string; messagingServiceSid?: string; quietStart?: string; quietEnd?: string;
  capCount?: number; capDays?: number; maxSegments?: number; perMinute?: number; optOutReminderDays?: number;
  brandPrefix?: string; optOutText?: string; helpText?: string; consentWording?: string; programDescription?: string; confirmationText?: string;
  keywordReplies?: string; allowedCountries?: string; webhookBaseUrl?: string; brandRegistrationId?: string; campaignRegistrationId?: string;
}
export interface ReadinessItem { key: string; label: string; ok: boolean; fix: string }
export interface TextSettingsView {
  settings: Row; webhooks: { inbound: string; status: string; baseMissing: boolean };
  readiness: { ready: boolean; items: ReadinessItem[] };
}

const bad = (m: string, hint?: string) => invalid(m, hint);
const blank = (v: unknown) => typeof v !== 'string' || v.trim() === '';

/** "HH:MM" to minutes after midnight. */
function minutes(v: string, what: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw bad(`${what} must be a time such as 21:00.`, 'Use 24-hour hours and minutes.');
  return Number(m[1]) * 60 + Number(m[2]);
}
function whole(v: unknown, what: string, min: number, max: number): number {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw bad(`${what} must be a whole number from ${min} to ${max}.`);
  return v as number;
}
function text(v: unknown, what: string, max: number, required = false): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (required && !s) throw bad(`${what} cannot be blank.`, 'Write the wording and save again.');
  if (s.length > max) throw bad(`${what} can be at most ${max} characters.`);
  return s;
}
const base = (u: unknown) => String(u ?? '').trim().replace(/\/+$/, '');

/** The base address Twilio calls: the setting, else OPS_BASE_URL, else a placeholder the screen flags. */
function webhookBase(settings: Row): { base: string; missing: boolean } {
  const b = base(settings.WebhookBaseUrl) || base(process.env.OPS_BASE_URL);
  return b ? { base: b, missing: false } : { base: 'https://your-ops-host', missing: true };
}

/** Everything the section and its checklist need (marketing.view). */
export async function textSettingsView(ctx: Ctx): Promise<TextSettingsView> {
  need(ctx, 'marketing.view', 'see text settings');
  const row = await marketing.textSettingsRow(ctx);
  const settings = await records.get(ctx, 'TextSettings', row.Id as string);
  const b = webhookBase(row);
  const twilio = process.env.MKT_SMS_PROVIDER === 'twilio' && !!process.env.TWILIO_ACCOUNT_SID?.trim() && !!process.env.TWILIO_AUTH_TOKEN?.trim();
  const items: ReadinessItem[] = [
    { key: 'sender', label: 'A sender number or Messaging Service is set', ok: !blank(row.SenderNumber) || !blank(row.MessagingServiceSid), fix: 'Enter the 10DLC number or the Messaging Service SID from Twilio.' },
    { key: 'brand', label: 'Brand registration is Verified', ok: row.BrandStatus === 'Verified', fix: 'Register the brand with Twilio, then mark it Verified here once Twilio approves it.' },
    { key: 'campaign', label: 'Campaign registration is Verified', ok: row.CampaignStatus === 'Verified', fix: 'Register the campaign with Twilio, then mark it Verified here once Twilio approves it.' },
    { key: 'consent', label: 'Consent wording is written', ok: !blank(row.ConsentWording) && !/^\s*DRAFT/i.test(String(row.ConsentWording)), fix: 'Write the exact words shown beside text consent checkboxes (the shipped default is a draft).' },
    { key: 'webhooks', label: 'A public base address is set for Twilio webhooks', ok: !b.missing, fix: 'Fill in the webhook base address, or set OPS_BASE_URL on the server.' },
    { key: 'twilio', label: 'Twilio is connected on the server', ok: twilio, fix: 'Set MKT_SMS_PROVIDER=twilio, TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in the server settings.' },
    { key: 'enabled', label: 'Texts are switched on', ok: row.Enabled === true, fix: 'Turn texts on once the items above are done.' },
  ];
  return {
    settings, webhooks: { inbound: `${b.base}/p/sms/in`, status: `${b.base}/p/sms/status`, baseMissing: b.missing },
    readiness: { ready: items.every((i) => i.ok), items },
  };
}

/** Saves the settings given (marketing.configure). Any key not named is left alone; registration status has its own path. */
export async function saveTextSettingsFor(ctx: Ctx, input: TextSettingsInput): Promise<Row> {
  need(ctx, 'marketing.configure', 'change text settings');
  const p: Row = {};
  const has = (k: keyof TextSettingsInput) => input[k] !== undefined;
  if (has('enabled')) p.Enabled = !!input.enabled;
  if (has('senderNumber')) {
    if (blank(input.senderNumber)) p.SenderNumber = null;
    else {
      const ph = marketing.smsPhone.parsePhone(String(input.senderNumber));
      if ('error' in ph) throw bad(`The sender number is not usable: ${ph.error}`, 'Enter the US number from Twilio, such as (212) 555-0100.');
      p.SenderNumber = ph.e164;
    }
  }
  if (has('messagingServiceSid')) {
    const s = String(input.messagingServiceSid ?? '').trim();
    if (s && !/^MG[0-9A-Za-z]{32}$/.test(s)) throw bad('A Messaging Service SID starts with MG and is 34 characters.', 'Copy it from the Messaging Service page in Twilio.');
    p.MessagingServiceSid = s || null;
  }
  if (has('quietStart')) p.QuietStartMinute = minutes(String(input.quietStart), 'Quiet hours start');
  if (has('quietEnd')) p.QuietEndMinute = minutes(String(input.quietEnd), 'Quiet hours end');
  if (has('capCount')) p.CapCount = whole(input.capCount, 'Texts per person', 1, 50);
  if (has('capDays')) p.CapDays = whole(input.capDays, 'Cap window in days', 1, 90);
  if (has('maxSegments')) p.MaxSegments = whole(input.maxSegments, 'Most segments per text', 1, 10);
  if (has('perMinute')) p.PerMinute = whole(input.perMinute, 'Texts per minute', 1, 600);
  if (has('optOutReminderDays')) p.OptOutReminderDays = whole(input.optOutReminderDays, 'Opt-out reminder days', 0, 365);
  if (has('brandPrefix')) p.BrandPrefix = text(input.brandPrefix, 'The brand prefix', 40);
  if (has('optOutText')) p.OptOutText = text(input.optOutText, 'The opt-out text', 160);
  if (has('helpText')) p.HelpText = text(input.helpText, 'The help text', 320, true);
  if (has('consentWording')) p.ConsentWording = text(input.consentWording, 'The consent wording', 1000);
  if (has('programDescription')) p.ProgramDescription = text(input.programDescription, 'The program description', 200, true);
  if (has('confirmationText')) p.ConfirmationText = text(input.confirmationText, 'The confirmation text', 320, true);
  if (has('keywordReplies')) {
    if (input.keywordReplies !== 'Provider' && input.keywordReplies !== 'Ops') throw bad('Keyword replies must be Provider or Ops.');
    p.KeywordReplies = input.keywordReplies;
  }
  if (has('allowedCountries')) {
    const list = [...new Set(String(input.allowedCountries).split(/[\s,]+/).map((c) => c.toUpperCase()).filter(Boolean))];
    if (!list.length || list.some((c) => !/^[A-Z]{2}$/.test(c))) throw bad('Allowed countries are two-letter codes such as US, separated by commas.');
    p.AllowedCountries = list;
  }
  if (has('webhookBaseUrl')) {
    const u = base(input.webhookBaseUrl);
    if (u) {
      let ok = false;
      try { const url = new URL(u); ok = (url.protocol === 'https:' || url.hostname === 'localhost') && !url.search && !url.hash && (url.pathname === '/' || url.pathname === ''); } catch { /* not a URL */ }
      if (!ok) throw bad('The webhook base address must be an https address with no path, such as https://ops.example.com.');
    }
    p.WebhookBaseUrl = u || null;
  }
  for (const [k, f] of [['brandRegistrationId', 'BrandRegistrationId'], ['campaignRegistrationId', 'CampaignRegistrationId']] as const) {
    if (has(k)) p[f] = text(input[k], 'The registration id', 100) || null;
  }
  if (!Object.keys(p).length) throw bad('Nothing to save.');
  const row = await marketing.textSettingsRow(ctx);
  return records.update(ctx, 'TextSettings', row.Id as string, p);
}

/** Records brand and campaign registration status (marketing.configure; the screen asks for a confirm first). */
export async function setRegistrationFor(ctx: Ctx, input: { brand?: string; campaign?: string; brandId?: string; campaignId?: string }): Promise<Row> {
  return marketing.smsSend.setRegistrationStatus(ctx, input);
}
