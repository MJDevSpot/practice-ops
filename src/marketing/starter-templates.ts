/**
 * Starter email templates: the kinds of email a services firm sends most, ready to copy from the Templates screen.
 * The list follows the template and campaign types the large marketing suites ship (welcome and onboarding,
 * newsletter, in-person and online event promotion, follow-up, launch or announcement, nurture, client story,
 * re-engagement) plus plain one-to-one emails for sales sequences.
 *
 * Seeded once, guarded by a Setting row, so a template someone deletes or rewrites is never put back. Text in square
 * brackets is for the person to replace. Every merge token carries a fallback, and no template holds an image, a
 * client name or a figure. The footer block adds the postal address and unsubscribe link when an email is saved.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db } from '../db/client';
import { withTx } from '../platform/context';
import { systemCtx } from '../platform/jobs';
import { create } from '../platform/records';
import type { Block, BlockDocument } from './types';

export const STARTER_TEMPLATES_DONE = 'mkt.starterTemplatesSeeded';

type Part =
  | { h: string; level?: 1 | 2 | 3 }
  | { p: string[] }
  | { list: string[] }
  | { button: string; href?: string }
  | { divider: true }
  | { space: number }
  | { columns: Part[][] };

export interface StarterTemplate {
  name: string; kind: 'Designed' | 'Plain'; subject: string; previewText?: string;
  /** Which default subscription type it belongs under; falls back to the first active type. */
  subscription: 'News and insights' | 'Events';
  /** Designed: the blocks in order. Plain: the body as typed. */
  parts?: Part[]; body?: string;
}

const FIRST = '{{ contact.FirstName | default: "there" }}';
const COMPANY = '{{ account.Name | default: "your team" }}';
const SENDER = '{{ sender.FirstName | default: "The team" }}';
const LINK = 'https://example.com/replace-this-link';
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Builds a block document from parts, with stable ids (b1, b2, …) and a footer at the end. */
export function documentFrom(parts: Part[]): BlockDocument {
  const blocks: Record<string, Block> = {};
  let n = 0;
  const add = (b: Block): string => { const id = `b${++n}`; blocks[id] = b; return id; };
  const place = (p: Part): string => {
    if ('h' in p) return add({ type: 'heading', props: { text: p.h, level: p.level ?? 2 } });
    if ('p' in p) return add({ type: 'text', props: { html: p.p.map((t) => `<p>${esc(t)}</p>`).join('') } });
    if ('list' in p) return add({ type: 'text', props: { html: `<ul>${p.list.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` } });
    if ('button' in p) return add({ type: 'button', props: { label: p.button, href: p.href ?? LINK } });
    if ('divider' in p) return add({ type: 'divider', props: {} });
    if ('space' in p) return add({ type: 'spacer', props: { height: p.space } });
    const id = add({ type: 'columns', props: {}, columns: [] });
    blocks[id]!.columns = p.columns.map((col) => col.map(place));
    return id;
  };
  const root = parts.map(place);
  root.push(add({ type: 'footer', props: {} }));
  return { version: 1, root, blocks };
}

const plain = (body: string): BlockDocument => ({ version: 1, root: ['body'], blocks: { body: { type: 'text', props: { html: body } } } });

export const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    name: 'Starter: Welcome', kind: 'Designed', subscription: 'News and insights',
    subject: `Welcome, ${FIRST}`, previewText: 'What to expect from us, and where to start.',
    parts: [
      { h: 'Welcome aboard', level: 1 },
      { p: [`Hi ${FIRST},`, 'Thank you for joining us. Here is what you can expect: [one sentence on what you send and how often].'] },
      { h: 'Three good places to start' },
      { list: ['[A guide or article that answers the first question people ask]', '[A short description of how you work with clients]', '[A way to talk to a person: a booking link or a phone number]'] },
      { button: 'Start here' },
      { p: ['If you have a question, reply to this email. A person reads every reply.', `${SENDER}`] },
    ],
  },
  {
    name: 'Starter: Newsletter', kind: 'Designed', subscription: 'News and insights',
    subject: '[Month]: [the one thing worth reading]', previewText: '[A sentence that makes the lead story worth opening.]',
    parts: [
      { h: '[Newsletter name], [month]', level: 1 },
      { p: [`Hi ${FIRST}, here is what we have been working on and thinking about this month.`] },
      { h: '[Lead story headline]' },
      { p: ['[Two or three sentences. Say what happened, why it matters to the reader, and what they can do with it.]'] },
      { button: 'Read the full story' },
      { divider: true },
      { columns: [
        [{ h: '[Second story]', level: 3 }, { p: ['[One or two sentences and a link.]'] }],
        [{ h: '[Third story]', level: 3 }, { p: ['[One or two sentences and a link.]'] }],
      ] },
      { divider: true },
      { h: 'Coming up', level: 3 },
      { list: ['[Date]: [event or deadline]', '[Date]: [event or deadline]'] },
      { p: ['Know someone who would find this useful? Forward it to them.'] },
    ],
  },
  {
    name: 'Starter: Event invitation', kind: 'Designed', subscription: 'Events',
    subject: `${FIRST}, join us at [event name] on [date]`, previewText: '[Where, when, and the one reason to come.]',
    parts: [
      { h: 'You are invited: [event name]', level: 1 },
      { p: [`Hi ${FIRST},`, '[One or two sentences on what the event is and who it is for.]'] },
      { columns: [
        [{ h: 'When', level: 3 }, { p: ['[Day, date]', '[Start time] to [end time]'] }],
        [{ h: 'Where', level: 3 }, { p: ['[Venue name]', '[Street address, city]'] }],
      ] },
      { h: 'What you will take away' },
      { list: ['[Outcome one]', '[Outcome two]', '[Outcome three]'] },
      { button: 'Save my seat' },
      { p: ['Places are limited. If you cannot make it, reply and we will send you the notes afterwards.'] },
    ],
  },
  {
    name: 'Starter: Webinar invitation', kind: 'Designed', subscription: 'Events',
    subject: 'Live on [date]: [webinar title]', previewText: '[What they will learn in the hour.]',
    parts: [
      { h: '[Webinar title]', level: 1 },
      { p: [`Hi ${FIRST},`, `[The problem this session solves, in one or two sentences, written for someone at ${COMPANY}.]`] },
      { p: ['[Day, date] at [time and time zone]. [Length] minutes, with time for questions.'] },
      { h: 'We will cover' },
      { list: ['[Topic one]', '[Topic two]', '[Topic three]'] },
      { h: 'Your hosts', level: 3 },
      { p: ['[Name, role] and [name, role].'] },
      { button: 'Register' },
      { p: ['Cannot attend live? Register anyway and we will send the recording.'] },
    ],
  },
  {
    name: 'Starter: Event follow-up', kind: 'Designed', subscription: 'Events',
    subject: 'Thank you for joining [event name]', previewText: 'The recording, the slides and one next step.',
    parts: [
      { h: 'Thank you for joining us', level: 1 },
      { p: [`Hi ${FIRST},`, 'Thank you for coming to [event name]. As promised, here is everything from the session.'] },
      { list: ['[Recording link]', '[Slides link]', '[The resource mentioned in the session]'] },
      { button: 'Watch the recording' },
      { h: 'What to do next' },
      { p: ['[One specific next step: book a call, try the checklist, send a question.]'] },
      { button: 'Book a time to talk' },
      { p: ['We read every reply, so tell us what you thought and what you would like covered next time.', `${SENDER}`] },
    ],
  },
  {
    name: 'Starter: Announcement', kind: 'Designed', subscription: 'News and insights',
    subject: 'New: [what is new, in five words]', previewText: '[Who it is for and what it changes for them.]',
    parts: [
      { h: 'Introducing [name of the service or offer]', level: 1 },
      { p: [`Hi ${FIRST},`, '[One or two sentences: what it is, and the problem it takes off the reader\'s plate.]'] },
      { h: 'What it does for you' },
      { list: ['[Benefit one, in the reader\'s terms]', '[Benefit two]', '[Benefit three]'] },
      { h: 'How it works', level: 3 },
      { p: ['[Two or three sentences on what happens after they say yes, and how long it takes.]'] },
      { button: 'See how it works' },
      { p: ['Questions? Reply to this email and we will answer them.'] },
    ],
  },
  {
    name: 'Starter: Insight (nurture)', kind: 'Designed', subscription: 'News and insights',
    subject: '[A useful idea, stated plainly]', previewText: '[The takeaway in one line.]',
    parts: [
      { h: '[The idea, as a headline]', level: 1 },
      { p: [`Hi ${FIRST},`, `[Name a problem that teams like ${COMPANY} run into, in one or two sentences.]`] },
      { p: ['[What we have seen work, in three or four sentences. One idea only. Give it away; do not sell.]'] },
      { h: 'Try this', level: 3 },
      { list: ['[Step one]', '[Step two]', '[Step three]'] },
      { button: 'Read the full guide' },
      { p: ['If this is on your mind right now, reply and tell us what you are working on.', `${SENDER}`] },
    ],
  },
  {
    name: 'Starter: Client story', kind: 'Designed', subscription: 'News and insights',
    subject: 'How [a company like yours] [achieved the result]', previewText: '[The result, in one line.]',
    parts: [
      { h: 'How [company type] [achieved the result]', level: 1 },
      { p: [`Hi ${FIRST},`, '[One sentence on who the client is, without naming them unless they agreed.]'] },
      { columns: [
        [{ h: 'The problem', level: 3 }, { p: ['[What was going wrong, and what it cost them.]'] }],
        [{ h: 'What we did', level: 3 }, { p: ['[The work, in two or three sentences.]'] }],
      ] },
      { h: 'The result' },
      { list: ['[Result one, with a number only if the client approved it]', '[Result two]'] },
      { p: ['"[A short quotation from the client, used with permission.]"'] },
      { button: 'Read the full story' },
      { p: ['Facing something similar? Reply and we will tell you how we would approach it.'] },
    ],
  },
  {
    name: 'Starter: Re-engagement', kind: 'Designed', subscription: 'News and insights',
    subject: `${FIRST}, should we keep sending these?`, previewText: 'One click either way. No hard feelings.',
    parts: [
      { h: 'Still want to hear from us?', level: 1 },
      { p: [`Hi ${FIRST},`, 'It has been a while since you opened one of our emails, and we do not want to fill your inbox with things you do not read.'] },
      { p: ['If you would like to keep getting [what you send], press the button and nothing changes.'] },
      { button: 'Keep me on the list' },
      { p: ['If not, you do not need to do anything else: use the unsubscribe link below, or choose which emails you get on the preferences page.'] },
      { h: 'What you may have missed', level: 3 },
      { list: ['[A recent article or guide]', '[A recent event or recording]'] },
    ],
  },
  {
    name: 'Starter: Meeting follow-up (plain)', kind: 'Plain', subscription: 'News and insights',
    subject: 'Following up on our conversation',
    body: `Hi ${FIRST},\n\nThank you for your time [today / on day]. Here is what I took away:\n\n- [What they are trying to do]\n- [What is in the way]\n- [What we agreed to look at]\n\nNext step: [the one thing that happens next, and who does it by when].\n\nIf I have any of that wrong, tell me and I will fix it.\n\n${SENDER}`,
  },
  {
    name: 'Starter: Introduction (plain)', kind: 'Plain', subscription: 'News and insights',
    subject: `A quick introduction, ${FIRST}`,
    body: `Hi ${FIRST},\n\n[One sentence on why you are writing to this person in particular: who suggested it, or what you noticed about ${COMPANY}.]\n\nWe help [type of company] with [the problem], usually when [the trigger that makes it urgent].\n\nWould a 20 minute call be useful? If so, pick a time here: [booking link]. If the timing is wrong, tell me and I will leave you in peace.\n\n${SENDER}`,
  },
  {
    name: 'Starter: Check-in (plain)', kind: 'Plain', subscription: 'News and insights',
    subject: 'Checking in',
    body: `Hi ${FIRST},\n\nIt has been a little while since we spoke, so I wanted to check in. Last time, [what they were working on or deciding].\n\nHas anything changed? I came across [an article, an idea, an example] that made me think of ${COMPANY}: [link or one-line summary].\n\nHappy to talk it through whenever suits you.\n\n${SENDER}`,
  },
];

/**
 * Creates the starter templates once. Returns how many were created; 0 when they were seeded before. Runs as the
 * System actor on channel Job, like the other marketing defaults.
 */
export async function ensureStarterTemplates(db: Db): Promise<{ created: number }> {
  const [hit] = await rows(db, sql`select 1 from "setting" where "name" = ${STARTER_TEMPLATES_DONE} and not "is_deleted"`);
  if (hit) return { created: 0 };
  const ctx = await systemCtx(db);
  return withTx(ctx, async (t) => {
    const o = { system: true } as const;
    const types = await rows<{ id: string; name: string }>(t.db, sql`select "id", "name" from "subscription_type" where "is_active" and not "is_deleted" order by "sort_order"`);
    const typeFor = (name: string) => (types.find((x) => x.name === name) ?? types[0])?.id ?? null;
    for (const s of STARTER_TEMPLATES) {
      await create(t, 'Email', {
        Name: s.name, Kind: s.kind, Class: 'Marketing', SubscriptionTypeId: typeFor(s.subscription), Subject: s.subject, PreviewText: s.previewText ?? null,
        Document: s.kind === 'Plain' ? plain(s.body ?? '') : documentFrom(s.parts ?? []), IsTemplate: true,
      }, o);
    }
    await create(t, 'Setting', { Name: STARTER_TEMPLATES_DONE, Value: true }, o);
    return { created: STARTER_TEMPLATES.length };
  });
}
