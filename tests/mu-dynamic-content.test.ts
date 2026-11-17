/** Phase 7 B.4 (#35): dynamic content by segment, list or lifecycle stage. Visibility, variants and smart subject. */
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { audienceFacts, matches, resolveDocument, type AudienceFacts } from '../src/marketing/audience-rules';
import { createBroadcast, scheduleBroadcast, snapshotBroadcast, updateBroadcast } from '../src/marketing/broadcast';
import { checkVersion, versionChecker } from '../src/marketing/checks';
import { saveVersion, setVersionChecker } from '../src/marketing/content';
import { dispatchDue } from '../src/marketing/dispatch';
import { addToList, removeFromList } from '../src/marketing/lists';
import { dynamicRenderStats, mergeBatch, mergeForRecipient, mergeInBatch, prefetchRecipients } from '../src/marketing/merge';
import { previewAs } from '../src/marketing/preview';
import { blockDocumentSchema, renderDocument } from '../src/marketing/render';
import { refreshSegment } from '../src/marketing/segments';
import { brandKitRow, settingsRow } from '../src/marketing/setup';
import type { Block, BlockDocument, OutboundMessage } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, loadRaw, obj, remove, update } from '../src/platform/records';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const SYS = { system: true } as const;
const OK_FETCH = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const env = { ...process.env };

let w: World;
let ctx: Ctx;
let sender: Row;
let subId: string;
let n = 0;
const uniq = (s: string) => `${s} ${++n}`;

const facts = (p: Partial<{ segmentIds: string[]; listIds: string[]; lifecycleStage: string | null }> = {}): AudienceFacts =>
  ({ segmentIds: new Set(p.segmentIds ?? []), listIds: new Set(p.listIds ?? []), lifecycleStage: p.lifecycleStage ?? null });

const footer: Block = { type: 'footer', props: {} };
/** A designed document: a heading with variants, a promo block shown only to `promoSeg`, a hidden-for-list block, a footer. */
function dynamicDoc(o: { segA: string; segB: string; listC: string; promoSeg: string }): BlockDocument {
  return {
    version: 1,
    root: ['h', 'promo', 'img', 'p', 'f'],
    blocks: {
      h: {
        type: 'heading', props: { text: 'Hello everyone', level: 1 },
        variants: [
          { key: 'a', when: { segmentIds: [o.segA] }, props: { text: 'Hello segment A' } },
          { key: 'b', when: { segmentIds: [o.segB] }, props: { text: 'Hello segment B' } },
          { key: 'c', when: { listIds: [o.listC] }, props: { text: 'Hello list C' } },
        ],
      },
      promo: {
        type: 'button', props: { label: 'Members only offer', href: 'https://example.com/members-only' },
        visibility: { show: { segmentIds: [o.promoSeg] } },
      },
      img: {
        type: 'image', props: { src: 'https://cdn.example.com/secret.png', alt: 'Secret banner', href: 'https://example.com/secret-banner' },
        visibility: { hide: { listIds: [o.listC] } },
      },
      p: { type: 'text', props: { html: '<p>Body for <a href="https://example.com/body">all</a></p>' } },
      f: footer,
    },
  };
}

async function contact(extra: Record<string, unknown> = {}): Promise<Row> {
  n += 1;
  return create(ctx, 'Contact', { FirstName: `Dyn${n}`, LastName: 'Person', Email: `dyn${n}@example.test`, ...extra }, SYS);
}
async function segment(rules: unknown = { field: 'LastName', op: 'eq', value: 'Nobody-at-all' }): Promise<string> {
  return (await create(ctx, 'Segment', { Name: uniq('Dyn segment'), Rules: rules }, SYS)).Id as string;
}
async function list(contactIds: string[] = []): Promise<string> {
  const l = await create(ctx, 'List', { Name: uniq('Dyn list'), Kind: 'Static' }, SYS);
  if (contactIds.length) await addToList(ctx, l.Id as string, contactIds);
  return l.Id as string;
}
/** A live SegmentMember row, written directly (as a refresh would). */
async function member(segmentId: string, contactIds: string[]): Promise<void> {
  await ledger.append(ctx, 'SegmentMember', contactIds.map((c) => ({ SegmentId: segmentId, ContactId: c, EnteredAt: NOW.toISOString() })));
}
/** A Designed email with the document saved as a version through content.saveVersion (checks run with an OK fetch). */
async function designed(doc: BlockDocument, opts: { cls?: 'Marketing' | 'Operational'; subject?: string } = {}): Promise<{ email: Row; version: Row }> {
  const email = await create(ctx, 'Email', {
    Name: uniq('Dyn email'), Kind: 'Designed', Class: opts.cls ?? 'Marketing', SubscriptionTypeId: opts.cls === 'Operational' ? null : subId,
    Subject: opts.subject ?? 'Default subject', Document: doc,
  }, SYS);
  const version = await saveVersion(ctx, email.Id as string);
  return { email: (await loadRaw(ctx, obj('Email'), email.Id as string))!, version };
}
const sendRow = (email: Row, version: Row, c: Row, id = `snd_DYN${String(++n).padStart(23, '0')}`): Row => ({
  Id: id, ContactId: c.Id, ToAddress: c.Email, Origin: 'Broadcast', EmailId: email.Id, EmailVersionId: version.Id, Class: email.Class, Channel: 'Ses',
});

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  sender = (await loadRaw(ctx, obj('User'), ctx.actor.userId, { unscoped: true }))!;
  subId = (await create(ctx, 'SubscriptionType', { Name: 'Dyn news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
  await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
  await update(ctx, 'BrandKit', (await brandKitRow(ctx)).Id as string, { PostalAddress: '1 High St, London', CompanyName: 'Example Co' }, SYS);
  const s = await settingsRow(ctx);
  await update(ctx, 'MarketingSettings', s.Id as string, { QuietStartMinute: 0, QuietEndMinute: 0 }, SYS);
});
beforeEach(() => { setVersionChecker((c, id) => versionChecker(c, id, { fetch: OK_FETCH })); });
afterEach(() => { setVersionChecker(null); setEmailChannel(null); });
afterAll(() => { process.env = { ...env }; });

describe('rules: matches and resolveDocument', () => {
  it('an undefined rule matches; empty arrays never match; any named segment, list or stage matches', () => {
    const f = facts({ segmentIds: ['seg_1'], listIds: ['lst_1'], lifecycleStage: 'Customer' });
    expect(matches(undefined, f)).toBe(true);
    expect(matches({}, f)).toBe(false);
    expect(matches({ segmentIds: [] }, f)).toBe(false);
    expect(matches({ segmentIds: [], listIds: [], lifecycleStages: [] }, f)).toBe(false);
    expect(matches({ segmentIds: ['seg_2', 'seg_1'] }, f)).toBe(true);
    expect(matches({ listIds: ['lst_1'] }, f)).toBe(true);
    expect(matches({ lifecycleStages: ['Lead', 'Customer'] }, f)).toBe(true);
    expect(matches({ segmentIds: ['seg_9'], lifecycleStages: ['Lead'] }, f)).toBe(false);
    expect(matches({ lifecycleStages: ['Customer'] }, facts())).toBe(false);
  });

  it('first matching variant wins, a contact in no variant gets the default, hidden blocks are gone, and equal outcomes share a key', () => {
    const doc = dynamicDoc({ segA: 'seg_A', segB: 'seg_B', listC: 'lst_C', promoSeg: 'seg_A' });
    const ab = resolveDocument(doc, facts({ segmentIds: ['seg_A', 'seg_B'] }));
    expect(ab.doc.blocks.h!.props.text).toBe('Hello segment A');
    expect(ab.doc.root).toContain('promo');
    const b = resolveDocument(doc, facts({ segmentIds: ['seg_B'] }));
    expect(b.doc.blocks.h!.props.text).toBe('Hello segment B');
    expect(b.doc.root).not.toContain('promo');
    expect(b.doc.blocks.promo).toBeUndefined();
    const c = resolveDocument(doc, facts({ listIds: ['lst_C'] }));
    expect(c.doc.blocks.h!.props.text).toBe('Hello list C');
    expect(c.doc.root).toEqual(['h', 'p', 'f']);
    const none = resolveDocument(doc, facts());
    expect(none.doc.blocks.h!.props.text).toBe('Hello everyone');
    expect(none.doc.root).toEqual(['h', 'img', 'p', 'f']);
    expect(new Set([ab.key, b.key, c.key, none.key]).size).toBe(4);
    expect(resolveDocument(doc, facts({ segmentIds: ['seg_B'], lifecycleStage: 'Lead' })).key).toBe(b.key);
  });

  it('a document with no rule that changes anything comes back as the same object', () => {
    const doc: BlockDocument = { version: 1, root: ['p', 'f'], blocks: { p: { type: 'text', props: { html: '<p>x</p>' } }, f: footer } };
    expect(resolveDocument(doc, facts()).doc).toBe(doc);
  });

  it('smart subject: same rules, first match wins, default subject otherwise', () => {
    const doc: BlockDocument = {
      version: 1, root: ['f'], blocks: { f: footer },
      subjectVariants: [
        { key: 'cust', when: { lifecycleStages: ['Customer'] }, subject: 'Thanks for being a customer', previewText: 'Customer news' },
        { key: 'seg', when: { segmentIds: ['seg_A'] }, subject: 'For segment A' },
      ],
    };
    expect(resolveDocument(doc, facts({ lifecycleStage: 'Customer', segmentIds: ['seg_A'] }))).toMatchObject({ subject: 'Thanks for being a customer', previewText: 'Customer news' });
    expect(resolveDocument(doc, facts({ segmentIds: ['seg_A'] })).subject).toBe('For segment A');
    expect(resolveDocument(doc, facts()).subject).toBeUndefined();
  });

  it('legacy showFor and hideFor are honoured as visibility', () => {
    const doc: BlockDocument = {
      version: 1, root: ['s', 'h', 'f'],
      blocks: { s: { type: 'text', props: { html: '<p>Shown to S</p>' }, showFor: 'seg_S' }, h: { type: 'text', props: { html: '<p>Hidden from H</p>' }, hideFor: 'seg_H' }, f: footer },
    };
    expect(resolveDocument(doc, facts()).doc.root).toEqual(['h', 'f']);
    expect(resolveDocument(doc, facts({ segmentIds: ['seg_S'] })).doc.root).toEqual(['s', 'h', 'f']);
    expect(resolveDocument(doc, facts({ segmentIds: ['seg_S', 'seg_H'] })).doc.root).toEqual(['s', 'f']);
  });

  it('hides column children too, and a hidden columns block takes its children with it', () => {
    const doc: BlockDocument = {
      version: 1, root: ['cols', 'f'],
      blocks: {
        cols: { type: 'columns', props: {}, columns: [['l'], ['r']] },
        l: { type: 'text', props: { html: '<p>Left</p>' }, visibility: { hide: { segmentIds: ['seg_X'] } } },
        r: { type: 'text', props: { html: '<p>Right</p>' } },
        f: footer,
      },
    };
    const r = resolveDocument(doc, facts({ segmentIds: ['seg_X'] }));
    expect(r.doc.blocks.cols!.columns).toEqual([[], ['r']]);
    expect(r.doc.blocks.l).toBeUndefined();
    const hidden = resolveDocument({ ...doc, blocks: { ...doc.blocks, cols: { ...doc.blocks.cols!, visibility: { show: { segmentIds: ['seg_Y'] } } } } }, facts());
    expect(hidden.doc.root).toEqual(['f']);
    expect(Object.keys(hidden.doc.blocks).sort()).toEqual(['f']);
  });
});

describe('schema', () => {
  const parse = (blocks: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    blockDocumentSchema.safeParse({ version: 1, root: Object.keys(blocks), blocks, ...extra });

  it('accepts visibility, variants and subjectVariants, and reads legacy showFor and hideFor as visibility', () => {
    const r = parse({
      a: { type: 'text', props: { html: '<p>x</p>' }, visibility: { show: { segmentIds: ['seg_1'] }, hide: { lifecycleStages: ['Customer'] } } },
      b: { type: 'heading', props: { text: 'T', level: 2 }, variants: [{ key: 'v1', when: { listIds: ['lst_1'] }, props: { text: 'Other' } }] },
      c: { type: 'text', props: { html: '<p>y</p>' }, showFor: 'seg_9' },
      d: { type: 'text', props: { html: '<p>z</p>' }, hideFor: 'seg_8' },
    }, { subjectVariants: [{ key: 's1', when: { segmentIds: ['seg_1'] }, subject: 'Hi' }] });
    expect(r.success).toBe(true);
    const d = r.data!;
    expect(d.blocks.c!.visibility).toEqual({ show: { segmentIds: ['seg_9'] } });
    expect(d.blocks.d!.visibility).toEqual({ hide: { segmentIds: ['seg_8'] } });
    expect(d.subjectVariants).toHaveLength(1);
  });

  it('refuses unknown keys, empty rules, duplicate variant keys and invalid variant props', () => {
    expect(parse({ a: { type: 'text', props: { html: 'x' }, visibility: { show: { segmentIds: ['seg_1'] }, sometimes: true } } }).success).toBe(false);
    expect(parse({ a: { type: 'text', props: { html: 'x' }, visibility: { show: { segments: ['seg_1'] } } } }).success).toBe(false);
    expect(parse({ a: { type: 'text', props: { html: 'x' }, visibility: { show: {} } } }).success).toBe(false);
    expect(parse({ a: { type: 'heading', props: { text: 'T', level: 1 }, variants: [{ key: 'v', when: { segmentIds: ['s'] }, props: { text: 'A' }, extra: 1 }] } }).success).toBe(false);
    expect(parse({ a: { type: 'heading', props: { text: 'T', level: 1 }, variants: [
      { key: 'v', when: { segmentIds: ['s'] }, props: { text: 'A' } }, { key: 'v', when: { segmentIds: ['t'] }, props: { text: 'B' } }] } }).success).toBe(false);
    expect(parse({ a: { type: 'button', props: { label: 'Go', href: 'https://x.test' }, variants: [{ key: 'v', when: { segmentIds: ['s'] }, props: { href: 'javascript:alert(1)' } }] } }).success).toBe(false);
    expect(parse({ a: { type: 'text', props: { html: 'x' } } }, { subjectVariants: [{ key: 's', when: { segmentIds: ['s'] }, subject: 'x', colour: 'red' }] }).success).toBe(false);
    expect(parse({ a: { type: 'text', props: { html: 'x' } } }, { subjectVariants: [{ key: 's', when: { segmentIds: ['s'] }, subject: '' }] }).success).toBe(false);
  });

  it('refuses rules on the footer (the unsubscribe link must reach everyone) and on saved section blocks', () => {
    expect(parse({ f: { type: 'footer', props: {}, visibility: { hide: { segmentIds: ['seg_1'] } } } }).success).toBe(false);
    expect(parse({ f: { type: 'footer', props: {}, showFor: 'seg_1' } }).success).toBe(false);
    expect(parse({ s: { type: 'section', props: { savedSectionId: 'sec_1' }, visibility: { show: { segmentIds: ['seg_1'] } } } }).success).toBe(false);
  });

  it('sanitises variant html like the block html', () => {
    const r = parse({ a: { type: 'text', props: { html: '<p>x</p>' }, variants: [{ key: 'v', when: { segmentIds: ['s'] }, props: { html: '<p>y</p><script>alert(1)</script>' } }] } });
    expect(r.success).toBe(true);
    expect(String(r.data!.blocks.a!.variants![0]!.props.html)).not.toContain('script');
  });
});

describe('rendering and version links', () => {
  it('the stored link list keeps the default links first and adds every variant link after them', async () => {
    const doc: BlockDocument = {
      version: 1, root: ['b', 'f'],
      blocks: {
        b: { type: 'button', props: { label: 'Default', href: 'https://example.com/default' }, variants: [{ key: 'v', when: { segmentIds: ['s'] }, props: { href: 'https://example.com/variant' } }] },
        f: footer,
      },
    };
    const r = await renderDocument(doc, await brandKitRow(ctx));
    expect(r.errors).toEqual([]);
    expect(r.links).toEqual(['https://example.com/default', 'https://example.com/variant']);
    expect(r.html).not.toContain('https://example.com/variant');
  });
});

describe('membership is read from rows at send time, never by re-running a segment', () => {
  it('a segment whose rules match but has no member row does not match; exited rows, removed list members and deleted segments match nobody', async () => {
    const c = await contact({ LastName: 'Rulematch', LifecycleStage: 'Customer' });
    const ruleOnly = await segment({ field: 'LastName', op: 'eq', value: 'Rulematch' });
    const live = await segment();
    const exited = await segment();
    const gone = await segment();
    await member(live, [c.Id as string]);
    await member(gone, [c.Id as string]);
    await ledger.append(ctx, 'SegmentMember', [{ SegmentId: exited, ContactId: c.Id, EnteredAt: NOW.toISOString(), ExitedAt: NOW.toISOString() }]);
    const kept = await list([c.Id as string]);
    const left = await list([c.Id as string]);
    await removeFromList(ctx, left, [c.Id as string]);
    await remove(ctx, 'Segment', gone);
    const doc: BlockDocument = {
      version: 1, root: ['f'], blocks: { f: footer },
      subjectVariants: [{ key: 'x', when: { segmentIds: [ruleOnly, live, exited, gone], listIds: [kept, left], lifecycleStages: ['Customer'] }, subject: 'x' }],
    };
    const f = (await audienceFacts(ctx, [c.Id as string], doc)).get(c.Id as string)!;
    expect([...f.segmentIds]).toEqual([live]);
    expect([...f.listIds]).toEqual([kept]);
    expect(f.lifecycleStage).toBe('Customer');
  });

  it('reads only what the document names', async () => {
    const c = await contact({ LifecycleStage: 'Lead' });
    const s1 = await segment();
    const s2 = await segment();
    await member(s1, [c.Id as string]);
    await member(s2, [c.Id as string]);
    const doc: BlockDocument = { version: 1, root: ['f'], blocks: { f: footer }, subjectVariants: [{ key: 'x', when: { segmentIds: [s1] }, subject: 'x' }] };
    const f = (await audienceFacts(ctx, [c.Id as string], doc)).get(c.Id as string)!;
    expect([...f.segmentIds]).toEqual([s1]);
    expect(f.lifecycleStage).toBeNull();
  });
});

describe('per-recipient merge', () => {
  it('hidden blocks leave no trace: no text, no alt text, no link and no click token', async () => {
    const segA = await segment(), segB = await segment();
    const inC = await contact();
    const listC = await list([inC.Id as string]);
    const { email, version } = await designed(dynamicDoc({ segA, segB, listC, promoSeg: segA }));
    expect(version.CheckResults).toEqual([]);
    expect(version.Links).toEqual(expect.arrayContaining(['https://example.com/members-only', 'https://example.com/secret-banner', 'https://example.com/body']));
    const msg = await mergeForRecipient(ctx, { version, send: sendRow(email, version, inC), contact: inC, sender });
    for (const part of [msg.html!, msg.text]) {
      expect(part).not.toContain('Members only offer');
      expect(part).not.toContain('Secret banner');
      expect(part).not.toContain('secret.png');
      expect(part).not.toContain('members-only');
      expect(part).not.toContain('secret-banner');
    }
    expect(msg.html).toContain('Hello list C');
    // Exactly one click token: the body link, at its stored index.
    const tokens = msg.html!.match(/\/p\/mkt\/c\/[^"]+/g) ?? [];
    expect(tokens).toHaveLength(1);
  });

  it('the A/B subject wins over a smart subject; otherwise the smart subject and its preview text are used', async () => {
    const seg = await segment();
    const c = await contact();
    await member(seg, [c.Id as string]);
    const doc: BlockDocument = { version: 1, root: ['p', 'f'], blocks: { p: { type: 'text', props: { html: '<p>Hi</p>' } }, f: footer },
      subjectVariants: [{ key: 'vip', when: { segmentIds: [seg] }, subject: 'VIP {{ contact.FirstName }}', previewText: 'Only for VIPs' }] };
    const { email, version } = await designed(doc);
    const smart = await mergeForRecipient(ctx, { version, send: sendRow(email, version, c), contact: c, sender });
    expect(smart.subject).toBe(`VIP ${String(c.FirstName)}`);
    expect(smart.html).toContain('Only for VIPs');
    const ab = await mergeForRecipient(ctx, { version, send: sendRow(email, version, c), contact: c, sender, variant: { subject: 'Variant B' } });
    expect(ab.subject).toBe('Variant B');
    const other = await contact();
    expect((await mergeForRecipient(ctx, { version, send: sendRow(email, version, other), contact: other, sender })).subject).toBe('Default subject');
  });

  it('an email without rules merges exactly as before (the stored html)', async () => {
    const c = await contact();
    const { email, version } = await designed({ version: 1, root: ['p', 'f'], blocks: { p: { type: 'text', props: { html: '<p>Plain body</p>' } }, f: footer } });
    const before = dynamicRenderStats.renders;
    const msg = await mergeForRecipient(ctx, { version, send: sendRow(email, version, c), contact: c, sender });
    expect(dynamicRenderStats.renders).toBe(before);
    expect(msg.html).toContain('Plain body');
  });

  it('renders once per version per resolved audience: three audiences and 3,000 recipients render three times', async () => {
    const segA = await segment(), segB = await segment();
    const lst = await create(ctx, 'List', { Name: uniq('Dyn big list'), Kind: 'Static' }, SYS);
    const listC = lst.Id as string;
    const { email, version } = await designed(dynamicDoc({ segA, segB, listC, promoSeg: segA }));
    const people: Row[] = [];
    for (let i = 0; i < 3000; i++) people.push({ Id: `ctc_BIG${String(i).padStart(23, '0')}`, FirstName: `P${i}`, Email: `big${i}@example.test` });
    await member(segA, people.slice(0, 1000).map((p) => p.Id as string));
    await member(segB, people.slice(1000, 2000).map((p) => p.Id as string));
    await ledger.append(ctx, 'ListMember', people.slice(2000).map((p) => ({ ListId: listC, ContactId: p.Id, AddedAt: NOW.toISOString(), Source: 'Manual' })));
    const batch = mergeBatch();
    await prefetchRecipients(ctx, batch, people.map((p) => ({ contact: p, sender, version })));
    const before = dynamicRenderStats.renders;
    const seen = new Map<string, number>();
    for (const p of people) {
      const m = await mergeInBatch(ctx, batch, { version, send: sendRow(email, version, p), contact: p, sender });
      const h = /Hello (segment A|segment B|list C|everyone)/.exec(m.html!)![1]!;
      seen.set(h, (seen.get(h) ?? 0) + 1);
    }
    expect(dynamicRenderStats.renders - before).toBe(3);
    expect(Object.fromEntries(seen)).toEqual({ 'segment A': 1000, 'segment B': 1000, 'list C': 1000 });
  }, 120_000);

  it('a saved version reproduces after the segment and the draft change', async () => {
    const seg = await segment({ field: 'LastName', op: 'eq', value: 'Repro' });
    const c = await contact({ LastName: 'Repro' });
    await refreshSegment(ctx, seg);
    const doc: BlockDocument = { version: 1, root: ['h', 'f'], blocks: {
      h: { type: 'heading', props: { text: 'Default', level: 1 }, variants: [{ key: 'r', when: { segmentIds: [seg] }, props: { text: 'Repro variant' } }] }, f: footer } };
    const { email, version } = await designed(doc);
    // Both merges sign an unsubscribe token stamped with the wall clock; freeze it so they cannot straddle a second.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      const first = await mergeForRecipient(ctx, { version, send: sendRow(email, version, c), contact: c, sender });
      expect(first.html).toContain('Repro variant');
      // The segment's rules change (no refresh) and the draft drops the rule: the saved version still sends the same.
      await update(ctx, 'Segment', seg, { Rules: { field: 'LastName', op: 'eq', value: 'Someone else' } }, SYS);
      await update(ctx, 'Email', email.Id as string, { Document: { version: 1, root: ['h', 'f'], blocks: { h: { type: 'heading', props: { text: 'Default', level: 1 } }, f: footer } } }, SYS);
      await saveVersion(ctx, email.Id as string);
      const again = await mergeForRecipient(ctx, { version, send: sendRow(email, version, c, String(first.tags.send_id)), contact: c, sender });
      expect(again.html).toBe(first.html);
      expect(again.text).toBe(first.text);
    } finally { vi.useRealTimers(); }
  });
});

describe('preview as contact', () => {
  it('shows the email as that contact would receive it', async () => {
    const segA = await segment(), segB = await segment();
    const a = await contact();
    await member(segA, [a.Id as string]);
    const listC = await list();
    const { email } = await designed(dynamicDoc({ segA, segB, listC, promoSeg: segA }));
    const pa = await previewAs(ctx, { emailId: email.Id as string, contactId: a.Id as string, mode: 'desktop' });
    expect(pa.html).toContain('Hello segment A');
    expect(pa.html).toContain('Members only offer');
    const other = await contact();
    const po = await previewAs(ctx, { emailId: email.Id as string, contactId: other.Id as string, mode: 'text' });
    expect(po.text).toContain('Hello everyone');
    expect(po.text).not.toContain('Members only offer');
    const dark = await previewAs(ctx, { emailId: email.Id as string, contactId: a.Id as string, mode: 'dark' });
    expect(dark.html).toContain('Hello segment A');
  });
});

describe('checks', () => {
  const codes = (r: { code: string }[]) => r.map((x) => x.code).sort();

  it('a rule naming a deleted segment or list warns, and the rule then matches nobody', async () => {
    const seg = await segment();
    const l = await list();
    const c = await contact();
    await member(seg, [c.Id as string]);
    const doc: BlockDocument = { version: 1, root: ['p', 'q', 'f'], blocks: {
      p: { type: 'text', props: { html: '<p>Seg</p>' }, visibility: { show: { segmentIds: [seg] } } },
      q: { type: 'text', props: { html: '<p>Everyone</p>' }, variants: [{ key: 'l', when: { listIds: [l] }, props: { html: '<p>List</p>' } }] },
      f: footer } };
    const { email, version } = await designed(doc);
    await remove(ctx, 'Segment', seg);
    await remove(ctx, 'List', l);
    const r = await checkVersion(ctx, version.Id as string, { fetch: OK_FETCH });
    expect(r.filter((x) => x.code === 'audience_rule_missing').map((x) => x.blockId).sort()).toEqual(['p', 'q']);
    expect(r.find((x) => x.code === 'audience_rule_missing')!.level).toBe('warning');
    const msg = await mergeForRecipient(ctx, { version, send: sendRow(email, version, c), contact: c, sender });
    expect(msg.html).not.toContain('Seg');
  });

  it('a block hidden for the whole audience warns', async () => {
    const seg = await segment();
    const doc: BlockDocument = { version: 1, root: ['p', 'f'], blocks: {
      p: { type: 'text', props: { html: '<p>Never seen</p>' }, visibility: { show: { segmentIds: [seg] }, hide: { segmentIds: [seg] } } }, f: footer } };
    const { version } = await designed(doc);
    const r = await checkVersion(ctx, version.Id as string, { fetch: OK_FETCH });
    expect(r.find((x) => x.code === 'block_hidden_for_all')).toMatchObject({ level: 'warning', blockId: 'p' });
  });

  it('a block hidden for the audience of a broadcast that uses the email warns', async () => {
    const l = await list();
    const doc: BlockDocument = { version: 1, root: ['p', 'f'], blocks: {
      p: { type: 'text', props: { html: '<p>Not for the list</p>' }, visibility: { hide: { listIds: [l] } } }, f: footer } };
    const { email, version } = await designed(doc);
    await createBroadcast(ctx, { name: uniq('Dyn bc'), emailId: email.Id as string, listId: l });
    const r = await checkVersion(ctx, version.Id as string, { fetch: OK_FETCH });
    expect(codes(r)).toContain('block_hidden_for_all');
  });

  it('an operational email with rules is a blocking check', async () => {
    const seg = await segment();
    const doc: BlockDocument = { version: 1, root: ['p', 'f'], blocks: {
      p: { type: 'text', props: { html: '<p>Receipt</p>' }, visibility: { show: { segmentIds: [seg] } } }, f: footer } };
    const { email, version } = await designed(doc, { cls: 'Operational' });
    expect(version.CheckResults).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'operational_rules', level: 'error' })]));
    expect(email.Status).toBe('Draft');
    const plain = await designed({ version: 1, root: ['p', 'f'], blocks: { p: { type: 'text', props: { html: '<p>Receipt</p>' } }, f: footer } }, { cls: 'Operational' });
    expect(codes(plain.version.CheckResults as { code: string }[])).not.toContain('operational_rules');
  });
});

describe('broadcast: content differs by segment, through the gate and deliver', () => {
  it('refreshes the segments the content rules name at snapshot, then sends each audience its own content', async () => {
    const fake = fakeProvider();
    setEmailChannel(fake);
    process.env.MKT_SANDBOX_INBOX = 'sandbox-inbox@example.test';
    const segA = await segment({ field: 'LastName', op: 'eq', value: 'Alpha' });
    const segB = await segment({ field: 'LastName', op: 'eq', value: 'Beta' });
    const a = await contact({ LastName: 'Alpha' });
    const b = await contact({ LastName: 'Beta' });
    const z = await contact({ LastName: 'Zulu' });
    // Neither segment has been refreshed: no member rows yet. The snapshot refreshes them (R2).
    const audience = await list([a.Id as string, b.Id as string, z.Id as string]);
    const doc = dynamicDoc({ segA, segB, listC: await list(), promoSeg: segA });
    doc.subjectVariants = [{ key: 'b', when: { segmentIds: [segB] }, subject: 'Beta subject' }];
    const { email } = await designed(doc);
    expect(email.Status).toBe('Ready');
    const bc = await createBroadcast(ctx, { name: uniq('Dyn broadcast'), emailId: email.Id as string, listId: audience });
    await updateBroadcast(ctx, bc.Id as string, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, bc.Id as string);
    await snapshotBroadcast(ctx, bc.Id as string, NOW);
    expect(await code(dispatchDue(ctx, { now: NOW }))).toBe('OK');
    const msgs: OutboundMessage[] = fake.accepted().map((x) => x.msg);
    expect(msgs).toHaveLength(3);
    const sends = await rows<{ id: string; contact_id: string; status: string }>(w.handle.db, sql`select "id", "contact_id", "status" from "send" where "broadcast_id" = ${bc.Id}`);
    const byContact = new Map(sends.map((s) => [s.contact_id, msgs.find((m) => m.tags.send_id === s.id)!]));
    expect(sends.every((s) => s.status === 'Sent')).toBe(true);
    expect(byContact.get(a.Id as string)!.html).toContain('Hello segment A');
    expect(byContact.get(a.Id as string)!.html).toContain('Members only offer');
    expect(byContact.get(b.Id as string)!.html).toContain('Hello segment B');
    expect(byContact.get(b.Id as string)!.html).not.toContain('Members only offer');
    expect(byContact.get(b.Id as string)!.subject).toContain('Beta subject');
    expect(byContact.get(z.Id as string)!.html).toContain('Hello everyone');
    expect(byContact.get(z.Id as string)!.subject).toContain('Default subject');
  });
});
