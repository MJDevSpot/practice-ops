/**
 * Phase 7 MCP tools (marketing usability). Packages add their tools here; every change is risk-marked.
 * Contract: docs/build/contract/marketing-usability.md, "MCP tools".
 */
import { z } from 'zod';
import { attachAsset, updateCampaign } from '../marketing/campaigns';
import { addToCampaign, removeFromCampaign } from '../marketing/memberships';
import { updateSequenceSettings } from '../marketing/sequences';
import { mergeDefaults, tokenCatalog } from '../marketing/tokens-catalog';
import { tool, type ToolDef } from './tool-kit';

const id = (what: string, first: string) => z.string().min(1).max(64).describe(`Id of the ${what}. Call ${first} first to find it; names are not accepted here.`);

export const MU_TOOLS: ToolDef[] = [
  // A.4 (#33): sales sequence settings. No send happens, so no human step.
  tool({
    name: 'update_sequence_settings', title: 'Change a sales sequence\'s settings', kind: 'write',
    description: 'Changes a sales sequence\'s send window, daily cap, pace between enrolments, campaign and re-enrolment rule. Settings left out stay as they are. '
      + 'The window is in each contact\'s time zone: a step due outside it waits for the next opening. The sequence\'s daily cap never lifts '
      + 'the mailbox\'s own daily cap (200 unless changed on the sequence screen); the lower of the two applies. Sales sequences only; a '
      + 'Marketing sequence is refused. Needs "Use sales sequences from own connected mailbox". Call query_records on Sequence first to find the Id.',
    input: {
      sequenceId: id('sales sequence', 'query_records'),
      sendWindow: z.object({
        days: z.array(z.number().int().min(1).max(7)).min(1).max(7).describe('ISO weekdays: 1 Monday through 7 Sunday.'),
        startMinute: z.number().int().min(0).max(1439).describe('Opening, in minutes after midnight (600 is 10:00).'),
        endMinute: z.number().int().min(0).max(1439).describe('Closing, in minutes after midnight (1020 is 17:00).'),
      }).nullable().optional().describe('When steps may send, in the contact\'s time zone. null removes the window (any time).'),
      mailboxDailyCap: z.number().int().min(1).max(2000).optional().describe('Most emails this sequence lets the mailbox send in 24 hours.'),
      paceMinutes: z.number().int().min(0).max(1440).optional().describe('Minutes between the first sends of contacts enrolled together.'),
      campaignId: id('campaign', 'query_records on Campaign').nullable().optional().describe('The campaign the sequence counts toward; null removes it.'),
      reEnrol: z.enum(['Never', 'AfterEnd']).optional().describe('Never: a contact who finished or exited this sequence cannot be enrolled again. AfterEnd (the default): they can.'),
    },
    run: (ctx, a) => updateSequenceSettings(ctx, {
      sequenceId: a.sequenceId,
      ...(a.sendWindow !== undefined ? { sendWindow: a.sendWindow } : {}),
      ...(a.mailboxDailyCap !== undefined ? { mailboxDailyCap: a.mailboxDailyCap } : {}),
      ...(a.paceMinutes !== undefined ? { paceMinutes: a.paceMinutes } : {}),
      ...(a.campaignId !== undefined ? { campaignId: a.campaignId } : {}),
      ...(a.reEnrol !== undefined ? { reEnrol: a.reEnrol } : {}),
    }),
  }),
  // B.1 (#40): campaigns as the hub. Nothing here sends or records consent, so no human step.
  tool({
    name: 'update_campaign', title: 'Change a campaign', kind: 'write',
    description: 'Changes a campaign\'s name, status, start and end date, budget, goal measure and goal target. Fields left out stay as they are; '
      + 'null clears a date, the budget or the goal. Dates are YYYY-MM-DD; the end may not fall before the start. The tracking (UTM) name never '
      + 'changes, so links already sent keep working. Needs "Edit marketing". Call query_records on Campaign first to find the Id.',
    input: {
      campaignId: id('campaign', 'query_records on Campaign'),
      name: z.string().min(1).max(200).optional().describe('New name.'),
      status: z.enum(['Planned', 'Active', 'Completed', 'Cancelled']).optional().describe('Completed and Cancelled campaigns take no new people.'),
      startDate: z.string().max(10).nullable().optional().describe('First day, YYYY-MM-DD; null clears it.'),
      endDate: z.string().max(10).nullable().optional().describe('Last day, YYYY-MM-DD; null clears it.'),
      budget: z.number().int().min(0).nullable().optional().describe('Budget in whole cents (150000 is $1,500.00); null clears it.'),
      goalMetric: z.enum(['Contacts', 'Replies', 'Meetings', 'Deals']).nullable().optional().describe('What the goal counts; null clears it.'),
      goalTarget: z.number().int().min(0).nullable().optional().describe('How many of the goal measure; null clears it.'),
    },
    run: (ctx, a) => updateCampaign(ctx, {
      campaignId: a.campaignId,
      ...(a.name !== undefined ? { name: a.name } : {}),
      ...(a.status !== undefined ? { status: a.status } : {}),
      ...(a.startDate !== undefined ? { startDate: a.startDate } : {}),
      ...(a.endDate !== undefined ? { endDate: a.endDate } : {}),
      ...(a.budget !== undefined ? { budget: a.budget } : {}),
      ...(a.goalMetric !== undefined ? { goalMetric: a.goalMetric } : {}),
      ...(a.goalTarget !== undefined ? { goalTarget: a.goalTarget } : {}),
    }),
  }),
  tool({
    name: 'attach_to_campaign', title: 'Tie an asset to a campaign', kind: 'write',
    description: 'Ties an email, broadcast, journey (type Automation), form, tracked link or sales sequence to a campaign, moves it to another '
      + 'campaign, or unties it (campaignId null). A form tied to a campaign makes everyone who fills it in a Responded member. A broadcast that '
      + 'is sending or sent keeps its campaign. Sends nothing. Needs the edit permission for that kind of asset ("Edit marketing", "Edit '
      + 'automations" for journeys, "Use sales sequences" for sequences). Call query_records on the asset\'s object and on Campaign first.',
    input: {
      campaignId: id('campaign', 'query_records on Campaign').nullable().describe('The campaign to tie the asset to; null unties it.'),
      type: z.enum(['Email', 'Broadcast', 'Automation', 'Form', 'TrackedLink', 'Sequence']).describe('The kind of asset. Journeys are Automation.'),
      id: id('asset', 'query_records on the asset\'s object'),
    },
    run: (ctx, a) => attachAsset(ctx, { campaignId: a.campaignId, type: a.type, id: a.id }),
  }),
  tool({
    name: 'add_to_campaign', title: 'Add people to a campaign', kind: 'write',
    description: 'Adds people to a campaign as Targeted members: by contact ids, and everyone currently in a list and in a segment, counted once. '
      + 'People already in the campaign stay exactly as they are. At most 2,000 people in one call; more is refused and nobody is added, so '
      + 'split the list or narrow the segment. Adding is not consent and sends nothing; sends still pass every check. Planned or Active '
      + 'campaigns only. Needs "Edit marketing". Returns { added, already }. Call query_records on Campaign, Contact, List or Segment first.',
    input: {
      campaignId: id('campaign', 'query_records on Campaign'),
      contactIds: z.array(id('contact', 'query_records on Contact')).max(2000).optional().describe('Contacts to add, up to 2,000.'),
      listId: id('list', 'query_records on List').optional().describe('Add everyone currently in this list.'),
      segmentId: id('segment', 'query_records on Segment').optional().describe('Add everyone currently in this segment (as of its last refresh).'),
    },
    run: (ctx, a) => addToCampaign(ctx, {
      campaignId: a.campaignId,
      ...(a.contactIds !== undefined ? { contactIds: a.contactIds } : {}),
      ...(a.listId !== undefined ? { listId: a.listId } : {}),
      ...(a.segmentId !== undefined ? { segmentId: a.segmentId } : {}),
    }),
  }),
  tool({
    name: 'remove_from_campaign', title: 'Remove a person from a campaign', kind: 'write',
    description: 'Takes one person out of a campaign. Only someone added by hand who is still Targeted can be removed; a member who came from a '
      + 'send, a form, a journey or an import, or who has moved past Targeted, is refused so reports stay true. Sends nothing. Needs "Edit '
      + 'marketing". Call query_records on CampaignMember (filter CampaignId) first to find the contact.',
    input: {
      campaignId: id('campaign', 'query_records on Campaign'),
      contactId: id('contact', 'query_records on CampaignMember'),
    },
    run: async (ctx, a) => { await removeFromCampaign(ctx, { campaignId: a.campaignId, contactId: a.contactId }); return { removed: true }; },
  }),
  // B.5 (#36): the personalisation tokens the caller may use. Read only.
  tool({
    name: 'list_tokens', title: 'List personalisation tokens', kind: 'read',
    description: 'Lists the merge tokens you may put in an email subject or body, grouped Contact, Company, Deal and Sender, with the default '
      + 'fallback set in marketing settings for each, if any. Write a token as {{ contact.FirstName | default: "there" }}: a marketing email '
      + 'whose token has neither an inline fallback nor a default is blocked by the pre-send checks. A fallback is plain text, at most 100 '
      + 'characters, with no quotes, braces or < >. Custom fields appear as contact.Custom.ApiName. Only fields you may see are listed; '
      + 'phone numbers and secret fields never are. Needs nothing beyond seeing the records.',
    input: {},
    run: async (ctx) => {
      const defaults: Record<string, string> = await mergeDefaults(ctx);
      return { tokens: (await tokenCatalog(ctx)).map((t) => ({ ...t, ...(Object.hasOwn(defaults, t.path) ? { defaultFallback: defaults[t.path] } : {}) })) };
    },
  }),
];
