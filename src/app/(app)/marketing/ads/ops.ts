import { ads, has, OpsError, records, type Ctx } from '../../../../services';
import type { AdPlatform, ConversionMap } from '../../../../marketing/ads-types';

/**
 * What the Ads screens do, with the caller's context passed in. Kept apart from the 'use server' file so tests can call it
 * with a world() context. Each function calls one service (or reads through the record verbs), which check permissions again.
 */

type Row = Record<string, unknown>;
type Opt = { id: string; name: string };
const PLATFORMS: AdPlatform[] = ['Google', 'Meta', 'LinkedIn'];

function need(ctx: Ctx, permission: string, what: string): void {
  if (!has(ctx, permission as never)) throw new OpsError('PERMISSION_DENIED', `You do not have permission to ${what}.`, `Ask an owner for the ${permission} permission.`);
}

/** Never lets a secret column out, whatever the record layer returned. */
const clean = (r: Row): Row => {
  const { TokenCiphertext: _t, ...rest } = r;
  return rest;
};
const capText = (v: unknown, n: number): string | null => (typeof v === 'string' && v ? v.slice(0, n) : null);

/** Connected ad accounts and, per platform, whether its adapter is configured (otherwise the screen says "not configured"). */
export async function listAccountsFor(ctx: Ctx): Promise<{ accounts: Row[]; platforms: { platform: AdPlatform; configured: boolean }[] }> {
  need(ctx, 'ads.view', 'view ad accounts');
  const r = await records.query(ctx, 'AdAccount', { orderBy: [{ field: 'Name' }], limit: 200 });
  const platforms = PLATFORMS.map((platform) => {
    try {
      ads.adAdapter(platform);
      return { platform, configured: true };
    } catch {
      return { platform, configured: false };
    }
  });
  return { accounts: (r.records as Row[]).map((a) => ({ ...clean(a), LastError: capText(a.LastError, 500) })), platforms };
}

/** Pulls spend now for one account (the last 7 days, or 90 on first import). */
export async function importNowFor(ctx: Ctx, accountId: string): Promise<Row> {
  need(ctx, 'ads.connect', 'run an ad import');
  return ads.spend.importSpend(ctx, accountId);
}

/** Disconnects an ad account: the sign-in is deleted, spend and uploads stay. */
export async function disconnectAccountFor(ctx: Ctx, accountId: string): Promise<Row> {
  need(ctx, 'ads.connect', 'disconnect an ad account');
  return clean(await ads.accounts.disconnect(ctx, accountId));
}

/** The accounts waiting for a choice, by name (never a token); only for the user who started the connect. */
export async function pendingAccountsFor(ctx: Ctx, pendingId: string): Promise<{ externalId: string; name: string; currency: string }[]> {
  need(ctx, 'ads.connect', 'connect an ad account');
  return ads.accounts.pendingAccounts(ctx, pendingId);
}

/** Connects the accounts chosen after a callback that found several. */
export async function chooseAccountsFor(ctx: Ctx, pendingId: string, externalIds: string[]): Promise<Row[]> {
  need(ctx, 'ads.connect', 'connect an ad account');
  return (await ads.accounts.chooseAccounts(ctx, pendingId, externalIds)).map(clean);
}

/** Ad campaigns with their mapped Example Co campaign, plus the Example Co campaigns and accounts to pick from. */
export async function listCampaignMappingFor(ctx: Ctx): Promise<{ entities: Row[]; campaigns: Opt[]; accounts: Opt[] }> {
  need(ctx, 'ads.view', 'view campaign mapping');
  const [e, a] = await Promise.all([
    records.query(ctx, 'AdEntity', { where: [{ field: 'Level', op: 'eq', value: 'Campaign' }], orderBy: [{ field: 'Name' }], limit: 500 }),
    records.query(ctx, 'AdAccount', { fields: ['Name', 'Platform'], orderBy: [{ field: 'Name' }], limit: 200 }),
  ]);
  const campaigns = await records.query(ctx, 'Campaign', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 500 })
    .then((r) => (r.records as Row[]).map((x) => ({ id: String(x.Id), name: String(x.Name) })), () => [] as Opt[]);
  return {
    entities: e.records as Row[], campaigns,
    accounts: (a.records as Row[]).map((x) => ({ id: String(x.Id), name: `${String(x.Platform)}: ${String(x.Name)}` })),
  };
}

/** Maps an ad campaign to a Example Co campaign by hand (null unmaps). A manual mapping is kept on re-import. */
export async function mapCampaignFor(ctx: Ctx, adEntityId: string, campaignId: string | null): Promise<Row> {
  need(ctx, 'ads.connect', 'map ad campaigns');
  return ads.accounts.mapCampaign(ctx, adEntityId, campaignId);
}

/** Spend per mapped Example Co campaign for a date range. */
export async function spendFor(ctx: Ctx, input: { from: string; to: string }): Promise<Row[]> {
  need(ctx, 'ads.view', 'view ad spend');
  return ads.spend.spendByCampaign(ctx, input);
}

export interface SettingsPatch { enabled?: boolean; dryRun?: boolean; map?: ConversionMap }

/**
 * The sentences the confirm step shows for the risky parts of a change: uploads turned on, dry run left, and each mapping
 * whose sendValue turns on (the service's own sentence, which says deal amounts will be sent to the platform). Empty = no confirm needed.
 */
export async function confirmTextsFor(ctx: Ctx, accountId: string, patch: SettingsPatch): Promise<string[]> {
  need(ctx, 'ads.connect', 'change conversion settings');
  const row = await records.get(ctx, 'AdAccount', accountId);
  const platform = String(row.Platform) as AdPlatform;
  const out: string[] = [];
  if (patch.enabled === true && !row.ConversionsEnabled) out.push(`Turn on conversion uploads: won and qualified deals will be reported to ${platform}.`);
  if (patch.dryRun === false && row.ConversionsDryRun !== false) out.push(`Leave dry run: uploads will be sent to ${platform} for real (in production; elsewhere they stay dry runs).`);
  if (patch.map) {
    const prev = ((row.ConversionMap ?? {}) as ConversionMap);
    if ((['won', 'qualified'] as const).some((k) => patch.map![k]?.sendValue === true && prev[k]?.sendValue !== true)) out.push(ads.conversions.sendValueConfirmText(platform));
  }
  return out;
}

/** Saves conversion settings. Any of the three risky switches is refused with CONFIRMATION_REQUIRED unless `confirm` is true. */
export async function saveConversionSettingsFor(ctx: Ctx, accountId: string, patch: SettingsPatch, confirm: boolean): Promise<Row> {
  need(ctx, 'ads.connect', 'change conversion settings');
  const texts = await confirmTextsFor(ctx, accountId, patch);
  if (texts.length && confirm !== true) throw new OpsError('CONFIRMATION_REQUIRED', 'This change needs your confirmation.', texts.join(' '));
  return clean(await ads.accounts.setConversionSettings(ctx, accountId, patch));
}

/** Conversion uploads, newest first, optionally for one account. Error text is capped and shown as text only. */
export async function listUploadsFor(ctx: Ctx, opts: { accountId?: string }): Promise<Row[]> {
  need(ctx, 'ads.view', 'view conversion uploads');
  const where = opts.accountId ? [{ field: 'AdAccountId', op: 'eq' as const, value: opts.accountId }] : [];
  const r = await records.query(ctx, 'ConversionUpload', { where, orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200 });
  return (r.records as Row[]).map((u) => ({ ...u, Error: capText(u.Error, 500) }));
}

/** Sends one upload now. Needs `ads.sendConversions` and the confirm; outside production it is a dry run. */
export async function sendUploadNowFor(ctx: Ctx, uploadId: string, confirm: boolean): Promise<Row> {
  need(ctx, 'ads.sendConversions', 'send a conversion upload');
  if (confirm !== true) throw new OpsError('CONFIRMATION_REQUIRED', 'Sending an upload needs your confirmation.', 'Confirm to send this conversion to the platform now.');
  return ads.conversions.sendNow(ctx, uploadId);
}

/** LinkedIn lead-gen form mappings with their last sync, and the Example Co forms, campaigns and LinkedIn accounts to pick from. */
export async function listLeadGenFor(ctx: Ctx): Promise<{ forms: Row[]; opsForms: Opt[]; campaigns: Opt[]; accounts: Opt[] }> {
  need(ctx, 'ads.view', 'view lead-gen forms');
  const pick = (object: string, where: { field: string; op: 'eq'; value: unknown }[] = []) =>
    records.query(ctx, object, { fields: ['Name'], where, orderBy: [{ field: 'Name' }], limit: 500 })
      .then((r) => (r.records as Row[]).map((x) => ({ id: String(x.Id), name: String(x.Name) })), () => [] as Opt[]);
  const [f, opsForms, campaigns, accounts] = await Promise.all([
    records.query(ctx, 'LeadGenForm', { orderBy: [{ field: 'Name' }], limit: 200 }),
    pick('Form'), pick('Campaign'), pick('AdAccount', [{ field: 'Platform', op: 'eq', value: 'LinkedIn' }]),
  ]);
  return { forms: f.records as Row[], opsForms, campaigns, accounts };
}

/** Maps a LinkedIn lead-gen form id to a Example Co form, with its field map and campaign. */
export async function saveLeadGenFor(ctx: Ctx, input: { accountId: string; externalFormId: string; formId: string; fieldMap: { question: string; maps: string }[]; campaignId?: string }): Promise<Row> {
  need(ctx, 'ads.connect', 'map a lead-gen form');
  return ads.leadGen.saveLeadGenForm(ctx, input);
}

/** Pulls new leads for one mapped form now. */
export async function syncLeadGenFor(ctx: Ctx, leadGenFormId: string): Promise<Row> {
  need(ctx, 'ads.connect', 'sync lead-gen forms');
  return ads.leadGen.syncLeadGen(ctx, leadGenFormId);
}
