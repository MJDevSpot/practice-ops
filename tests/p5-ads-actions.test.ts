/** Package 5.S1: the Ads screens' operations (the code behind the server actions): one service per action, permissions, confirms. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  chooseAccountsFor, confirmTextsFor, disconnectAccountFor, importNowFor, listAccountsFor, pendingAccountsFor, listCampaignMappingFor, listLeadGenFor,
  listUploadsFor, mapCampaignFor, saveConversionSettingsFor, saveLeadGenFor, sendUploadNowFor, spendFor,
} from '../src/app/(app)/marketing/ads/ops';
import { rows, type Row } from '../src/db/client';
import { chooseAccounts, finishConnect, startConnect } from '../src/marketing/ads';
import { sendValueConfirmText } from '../src/marketing/ads-conversions';
import { AD_PLATFORMS } from '../src/marketing/ads-objects';
import { fakeAdAdapter, setAdAdapter, type AdPlatform } from '../src/marketing/ads-types';
import { createForm, publishForm } from '../src/marketing/forms';
import type { FormField } from '../src/marketing/p3-types';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const SYS = { system: true } as const;
const NOW = new Date('2026-11-12T15:00:00Z');
const ACCESS = `ya29.${'a0AfH6SMB'.repeat(30)}`;
const EMAIL: FormField = { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true };

let w: World;
let marketing: Ctx; // ads.view + ads.connect, not ads.sendConversions
let sales: Ctx; // none of the ads permissions
let n = 0;
const uniq = (s: string) => `${s}-${++n}`;
const accounts = {} as Record<AdPlatform, string>;

async function connect(p: AdPlatform): Promise<string> {
  setAdAdapter(p, fakeAdAdapter(p, {
    tokens: { accessToken: ACCESS, expiresAt: '2027-01-10T00:00:00.000Z', scope: 'x' },
    accounts: [{ externalId: uniq(`ext-${p}`), name: `${p} account`, currency: 'USD', timeZone: 'America/Chicago' }],
  }));
  const { url } = await startConnect(w.owner, p);
  const done = await finishConnect(w.handle.db, { platform: p, code: uniq('code'), state: new URL(url).searchParams.get('state')!, now: w.owner.now });
  const [acct] = await chooseAccounts(w.owner, done.pendingId, [done.accounts[0]!.externalId]);
  return acct!.Id as string;
}

beforeAll(async () => {
  w = await world();
  marketing = (await addUser(w, 'Marketa', 'Marketing')).ctx;
  sales = (await addUser(w, 'Salvo', 'Sales')).ctx;
  for (const p of AD_PLATFORMS) accounts[p] = await connect(p);
});
afterEach(() => { for (const p of AD_PLATFORMS) setAdAdapter(p, null); });

const account = async (id: string) => (await rows<Row>(w.handle.db, sql`select * from "ad_account" where "id" = ${id}`))[0]!;

describe('accounts', () => {
  it('lists accounts with status and each platform configured flag, and never a token', async () => {
    for (const p of AD_PLATFORMS) setAdAdapter(p, fakeAdAdapter(p));
    const r = await listAccountsFor(marketing);
    expect(r.accounts.some((a) => a.Id === accounts.Google && a.Status === 'Connected')).toBe(true);
    expect(r.platforms.map((x) => x.platform).sort()).toEqual([...AD_PLATFORMS].sort());
    expect(JSON.stringify(r)).not.toContain('TokenCiphertext');
    expect(JSON.stringify(r)).not.toContain(ACCESS);
  });

  it('imports now through the import service and disconnects through the connect service', async () => {
    setAdAdapter('Meta', fakeAdAdapter('Meta'));
    const r = await importNowFor(marketing, accounts.Meta);
    expect(r).toHaveProperty('upserted');
    const d = await disconnectAccountFor(w.owner, await connect('Meta'));
    expect(d.Status).toBe('Disconnected');
    expect(d.ConversionsEnabled).toBe(false);
  });

  it('lists pending accounts by name for the user who started the connect, refusing others and used ids', async () => {
    const ext = uniq('ext-pend');
    setAdAdapter('Google', fakeAdAdapter('Google', {
      tokens: { accessToken: ACCESS, expiresAt: '2027-01-10T00:00:00.000Z', scope: 'x' },
      accounts: [{ externalId: ext, name: 'Brand account', currency: 'USD', timeZone: 'America/Chicago' }, { externalId: `${ext}b`, name: 'Second', currency: 'GBP', timeZone: 'UTC' }],
    }));
    const { url } = await startConnect(w.owner, 'Google');
    const done = await finishConnect(w.handle.db, { platform: 'Google', code: uniq('code'), state: new URL(url).searchParams.get('state')!, now: w.owner.now });
    const list = await pendingAccountsFor(w.owner, done.pendingId);
    expect(list.map((a) => a.name)).toEqual(['Brand account', 'Second']);
    expect(JSON.stringify(list)).not.toContain(ACCESS);
    expect(await code(pendingAccountsFor(sales, done.pendingId))).toBe('PERMISSION_DENIED');
    expect(await code(pendingAccountsFor(marketing, done.pendingId))).toBe('NOT_FOUND');
    await chooseAccountsFor(w.owner, done.pendingId, [ext]);
    expect(await code(pendingAccountsFor(w.owner, done.pendingId))).toBe('NOT_FOUND');
  });

  it('refuses the account choice without a valid pending id', async () => {
    expect(await code(chooseAccountsFor(marketing, 'apd_nope', ['x']))).toBe('UNAUTHENTICATED');
  });
});

describe('campaign mapping', () => {
  it('lists campaign entities and maps one manually, unmapping with null', async () => {
    const entity = await create(w.owner, 'AdEntity', { Name: uniq('Brand <b>Search</b>'), AdAccountId: accounts.Google, Level: 'Campaign', ExternalId: uniq('c') }, SYS);
    const camp = await create(w.owner, 'Campaign', { Name: uniq('Fall'), UtmCampaign: uniq('fall') }, SYS);
    const mapped = await mapCampaignFor(marketing, entity.Id as string, camp.Id as string);
    expect(mapped).toMatchObject({ CampaignId: camp.Id, MappedBy: 'Manual' });
    const list = await listCampaignMappingFor(marketing);
    expect(list.entities.find((e) => e.Id === entity.Id)).toMatchObject({ CampaignId: camp.Id, MappedBy: 'Manual' });
    expect(list.campaigns.some((c) => c.id === camp.Id)).toBe(true);
    expect((await mapCampaignFor(marketing, entity.Id as string, null)).CampaignId).toBeNull();
  });
});

describe('spend', () => {
  it('returns spend by campaign for a range and refuses a bad range', async () => {
    expect(Array.isArray(await spendFor(marketing, { from: '2026-10-01', to: '2026-11-01' }))).toBe(true);
    expect(await code(spendFor(marketing, { from: '2026-11-02', to: '2026-11-01' }))).toBe('VALIDATION');
  });
});

describe('conversion settings and the confirm step', () => {
  it('saves a mapping with sendValue off and a dry-run setting without any confirm', async () => {
    const r = await saveConversionSettingsFor(marketing, accounts.Google, { map: { won: { action: 'customers/1/conversionActions/2' } }, dryRun: true }, false);
    expect(r.ConversionMap).toMatchObject({ won: { action: 'customers/1/conversionActions/2' } });
    expect(r.ConversionsEnabled).toBe(false);
  });

  it('needs the confirm for each of the three risky switches, and changes nothing without it', async () => {
    const id = accounts.Google;
    expect(await code(saveConversionSettingsFor(w.owner, id, { enabled: true }, false))).toBe('CONFIRMATION_REQUIRED');
    expect((await account(id)).conversions_enabled).toBe(false);
    expect(await code(saveConversionSettingsFor(w.owner, id, { dryRun: false }, false))).toBe('CONFIRMATION_REQUIRED');
    expect((await account(id)).conversions_dry_run).toBe(true);
    expect(await code(saveConversionSettingsFor(w.owner, id, { map: { won: { action: 'a', sendValue: true } } }, false))).toBe('CONFIRMATION_REQUIRED');
    expect(((await account(id)).conversion_map as { won?: { sendValue?: boolean } }).won?.sendValue).not.toBe(true);
  });

  it('applies each risky switch once confirmed, as someone with ads.sendConversions', async () => {
    const id = accounts.Meta;
    expect((await saveConversionSettingsFor(w.owner, id, { enabled: true }, true)).ConversionsEnabled).toBe(true);
    expect((await saveConversionSettingsFor(w.owner, id, { dryRun: false }, true)).ConversionsDryRun).toBe(false);
    const v = await saveConversionSettingsFor(w.owner, id, { map: { won: { action: 'Purchase', sendValue: true } } }, true);
    expect(v.ConversionMap).toMatchObject({ won: { action: 'Purchase', sendValue: true } });
    // turning things off is not risky and needs no confirm
    expect((await saveConversionSettingsFor(w.owner, id, { enabled: false, dryRun: true }, false)).ConversionsEnabled).toBe(false);
  });

  it('a confirm does not widen permission: ads.connect alone is still refused', async () => {
    expect(await code(saveConversionSettingsFor(marketing, accounts.LinkedIn, { enabled: true }, true))).toBe('PERMISSION_DENIED');
    expect(await code(saveConversionSettingsFor(sales, accounts.LinkedIn, { map: { won: { action: 'a' } } }, false))).toBe('PERMISSION_DENIED');
  });

  it('states the sendValue text from the service and that amounts go to that platform', async () => {
    const id = accounts.LinkedIn;
    const t = await confirmTextsFor(w.owner, id, { map: { won: { action: 'urn:lla:1', sendValue: true } }, enabled: true, dryRun: false });
    expect(t).toContain(sendValueConfirmText('LinkedIn'));
    expect(t.some((s) => /dry run/i.test(s))).toBe(true);
    expect(t.some((s) => /turn on/i.test(s))).toBe(true);
    expect(await confirmTextsFor(w.owner, id, { dryRun: true })).toEqual([]);
  });
});

describe('uploads and Send now', () => {
  async function failedUpload(): Promise<string> {
    const c = await create(w.owner, 'Contact', { LastName: uniq('Buyer'), Email: `${uniq('b')}@example.com` });
    const [pl] = await rows<{ id: string }>(w.handle.db, sql`select "id" from "pipeline" where "name" = 'Sales'`);
    const [st] = await rows<{ id: string }>(w.handle.db, sql`select "id" from "pipeline_stage" where "pipeline_id" = ${pl!.id} limit 1`);
    const d = await create(w.owner, 'Deal', { Name: uniq('Deal'), PrimaryContactId: c.Id, PipelineId: pl!.id, StageId: st!.id, Amount: 100_000, CloseDate: '2026-12-01' });
    const key = uniq('up');
    await ledger.append(w.owner, 'ConversionUpload', [{
      AdAccountId: accounts.Google, Platform: 'Google', DealId: d.Id, ContactId: c.Id, Event: 'Won', ConversionAction: 'customers/1/conversionActions/2',
      OccurredAt: NOW.toISOString(), Status: 'Failed', Error: 'Platform said no', Attempts: 1, UploadKey: key, SentAt: NOW.toISOString(),
    }]);
    return (await rows<{ id: string }>(w.handle.db, sql`select "id" from "conversion_upload" where "upload_key" = ${key}`))[0]!.id;
  }

  it('lists uploads with status and skip reason, filtered by account', async () => {
    const id = await failedUpload();
    const list = await listUploadsFor(marketing, {});
    expect(list.find((u) => u.Id === id)).toMatchObject({ Status: 'Failed' });
    expect((await listUploadsFor(marketing, { accountId: accounts.Meta })).some((u) => u.Id === id)).toBe(false);
  });

  it('Send now needs the confirm and ads.sendConversions, then calls the send service (a dry run outside production)', async () => {
    const id = await failedUpload();
    expect(await code(sendUploadNowFor(w.owner, id, false))).toBe('CONFIRMATION_REQUIRED');
    expect(await code(sendUploadNowFor(marketing, id, true))).toBe('PERMISSION_DENIED');
    expect(await code(sendUploadNowFor(sales, id, true))).toBe('PERMISSION_DENIED');
    setAdAdapter('Google', fakeAdAdapter('Google'));
    const r = await sendUploadNowFor(w.owner, id, true);
    expect(r.Id).toBe(id);
    expect(r.Status).not.toBe('Failed');
  });
});

describe('lead-gen forms', () => {
  it('maps a LinkedIn form id to a Example Co form and lists it with the last sync', async () => {
    const f = await createForm(w.owner, { name: uniq('LG'), fields: [EMAIL] });
    const saved = await saveLeadGenFor(marketing, { accountId: accounts.LinkedIn, externalFormId: uniq('urn:li:form'), formId: f.Id as string, fieldMap: [{ question: 'Work Email', maps: 'email' }] });
    expect(saved).toMatchObject({ FormId: f.Id, Status: 'Active' });
    const list = await listLeadGenFor(marketing);
    const got = list.forms.find((x) => x.Id === saved.Id);
    expect(got).toBeTruthy();
    expect(got).toHaveProperty('LastSyncAt');
    expect(list.opsForms.some((x) => x.id === f.Id)).toBe(true);
  });

  it('refuses a Google account and refuses without ads.connect', async () => {
    const f = await createForm(w.owner, { name: uniq('LG2'), fields: [EMAIL] });
    await publishForm(w.owner, f.Id as string).catch(() => null);
    expect(await code(saveLeadGenFor(marketing, { accountId: accounts.Google, externalFormId: 'x', formId: f.Id as string, fieldMap: [] }))).toBe('VALIDATION');
    expect(await code(saveLeadGenFor(sales, { accountId: accounts.LinkedIn, externalFormId: 'x', formId: f.Id as string, fieldMap: [] }))).toBe('PERMISSION_DENIED');
  });
});

describe('permissions without any ads permission', () => {
  it('every read and write is refused', async () => {
    const id = accounts.Google;
    expect(await code(listAccountsFor(sales))).toBe('PERMISSION_DENIED');
    expect(await code(listCampaignMappingFor(sales))).toBe('PERMISSION_DENIED');
    expect(await code(spendFor(sales, { from: '2026-11-01', to: '2026-11-02' }))).toBe('PERMISSION_DENIED');
    expect(await code(listUploadsFor(sales, {}))).toBe('PERMISSION_DENIED');
    expect(await code(listLeadGenFor(sales))).toBe('PERMISSION_DENIED');
    expect(await code(importNowFor(sales, id))).toBe('PERMISSION_DENIED');
    expect(await code(disconnectAccountFor(sales, id))).toBe('PERMISSION_DENIED');
    expect(await code(mapCampaignFor(sales, 'ade_x', null))).toBe('PERMISSION_DENIED');
    expect(await code(chooseAccountsFor(sales, 'apd_x', ['x']))).toBe('PERMISSION_DENIED');
  });
});
