/**
 * Automation registry entries (Phase 3, group `Automation`): CRM rules, marketing journeys and per-asset actions share
 * one engine. Spread into the registry by `src/platform/objects.ts`; tables in the frozen `0130_p3_objects`, guards and
 * partial uniques in `0130_p3_guards`. Automation and AutomationVersion are service-only (`genericWrite: false`).
 */
import { defineObject, f, type ObjectDef } from '../platform/fields';
import { TRIGGER_KINDS } from './types';

const req = { required: true } as const;
const c = { computed: true } as const;

export const AUTOMATION_KINDS = ['Rule', 'Journey', 'AssetAction'] as const;
export const SUBJECT_TYPES = ['Contact', 'Deal', 'Account'] as const;
export const AUTOMATION_STATUSES = ['Draft', 'Active', 'Paused', 'Archived'] as const;
export const RUN_STATUSES = ['Active', 'Waiting', 'Completed', 'Exited', 'Failed'] as const;
export const RUN_EXIT_REASONS = ['Completed', 'Goal', 'Suppressed', 'Manual', 'StepRemoved', 'Archived', 'Failed', 'Replied', 'Booked', 'DealCreated', 'NoLongerMatching'] as const;
export const STEP_OUTCOMES = ['Done', 'Yes', 'No', 'Waiting', 'TimedOut', 'Blocked', 'Skipped', 'Failed'] as const;
export const SIGNAL_STATUSES = ['Pending', 'Matched', 'Ignored'] as const;

const ledger = { ledger: true, read: 'automation.view', write: null, group: 'Automation' } as const;

export const AUTO_OBJECTS: ObjectDef[] = [
  defineObject({
    name: 'Automation', prefix: 'aut', label: 'Automation', plural: 'Automations', group: 'Automation',
    read: 'automation.view', write: 'automation.edit', genericWrite: false,
    fields: {
      Kind: f.pick(AUTOMATION_KINDS, { ...req, immutable: true }), SubjectType: f.pick(SUBJECT_TYPES, { ...req, immutable: true }),
      Status: f.pick(AUTOMATION_STATUSES, { ...c, default: 'Draft' }),
      Triggers: f.json({ ...req, help: 'TriggerSpec[].' }),
      EntryPolicy: f.pick(['Once', 'ReEnter'], { default: 'Once' }), ReEntryTriggerIds: f.json({ help: 'Trigger ids that may start a second run (ReEnter only).' }),
      SuppressionListId: f.ref('List', { label: 'Suppression list' }), SuppressionSegmentId: f.ref('Segment', { label: 'Suppression segment' }),
      Goal: f.json({ help: 'Segment rule; a contact who matches leaves with reason Goal.' }),
      CurrentVersion: f.int({ ...c, default: 0 }), CampaignId: f.ref('Campaign'),
      // Phase 7 (#42): journey exits, timing and wider suppression. Missing means today's behaviour.
      Exits: f.json({ help: 'JourneyExits: { reply, meeting, dealCreated, companyWide } booleans; missing means all off.' }),
      ExitRules: f.json({ help: 'SequenceExitRules shape: { onReply: email | text | any }; default any.' }),
      Window: f.json({ help: '{ days: [1..7], startMinute, endMinute } in the contact time zone; missing means any time.' }),
      PauseDates: f.json({ help: '[{ from, to }] dates, inclusive; sends wait until after.' }),
      LeaveWhenNoLongerMatching: f.bool({ default: false, help: 'Segment-triggered journeys: exit when the contact leaves the segment.' }),
      SuppressionListIds: f.json({ help: 'Extra suppression lists (string[]), read with SuppressionListId.' }),
      SuppressionSegmentIds: f.json({ help: 'Extra suppression segments (string[]), read with SuppressionSegmentId.' }),
      ReplyMatch: f.pick(['Thread', 'AnyInbound'], { help: 'Phase 8: Thread counts only replies to this journey\'s messages; blank means AnyInbound (journeys before Phase 8).' }),
      ActivatedById: f.ref('User', { ...c, label: 'Activated by' }), ActivatedAt: f.datetime(c),
      Active: f.int({ ...c, default: 0 }), Completed: f.int({ ...c, default: 0 }), Exited: f.int({ ...c, default: 0 }),
    },
  }),
  defineObject({
    name: 'AutomationVersion', prefix: 'auv', label: 'Automation version', plural: 'Automation versions', group: 'Automation',
    read: 'automation.view', write: 'automation.edit', genericWrite: false, uniques: [['AutomationId', 'VersionNumber']],
    fields: {
      AutomationId: f.ref('Automation', { ...req, immutable: true }), VersionNumber: f.int(req),
      Graph: f.json({ ...req, help: 'AutomationGraph: { start, steps }.' }), Note: f.text(),
    },
  }),

  // Ledger lane.
  defineObject({
    ...ledger, name: 'AutomationSignal', prefix: 'asg', label: 'Automation signal', plural: 'Automation signals', uniques: [['DedupeKey']],
    fields: {
      Kind: f.pick(TRIGGER_KINDS, req), SubjectType: f.pick(SUBJECT_TYPES, req), SubjectId: f.id(req), ContactId: f.id(),
      Payload: f.json({ help: 'At most 2 KB; visitor-supplied values are copied capped and never interpreted.' }),
      CausedByRunId: f.id(), Depth: f.int({ default: 0 }), Status: f.pick(SIGNAL_STATUSES, req),
      OccurredAt: f.datetime(req), ProcessedAt: f.datetime(), DedupeKey: f.text(req),
    },
  }),
  defineObject({
    ...ledger, name: 'AutomationRun', prefix: 'aur', label: 'Automation run', plural: 'Automation runs', // one live run per subject: 0130_p3_guards
    fields: {
      AutomationId: f.id(req), SubjectType: f.pick(SUBJECT_TYPES, req), SubjectId: f.id(req), ContactId: f.id(),
      Status: f.pick(RUN_STATUSES, req), CurrentStepId: f.text(), WakeAt: f.datetime(),
      WaitFor: f.json({ help: 'EventMatch and the timeout step.' }), EntryNumber: f.int({ ...req, default: 1 }), TriggerSignalId: f.id(),
      EnteredAt: f.datetime(req), ExitedAt: f.datetime(), ExitReason: f.pick(RUN_EXIT_REASONS),
      LastError: f.text({ maxLength: 500 }), Attempts: f.int(),
    },
  }),
  defineObject({
    ...ledger, name: 'AutomationStepLog', prefix: 'asl', label: 'Automation step log', plural: 'Automation step logs', appendOnly: true, uniques: [['StepKey']],
    fields: {
      RunId: f.id(req), AutomationId: f.id(req), StepId: f.text(req), VersionNumber: f.int(req), Outcome: f.pick(STEP_OUTCOMES, req),
      Detail: f.text({ maxLength: 500 }), SendId: f.id(), RecordId: f.id(), OccurredAt: f.datetime(req),
      StepKey: f.text({ ...req, help: '<run>:<entry>:<step>:<visit>; a duplicate means the step already ran.' }),
    },
  }),
];
