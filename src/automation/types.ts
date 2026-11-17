/** Types shared across the automation engine packages (PM-owned, contract `docs/build/contract/phase-3.md`). Changing one needs the PM. */
import type { EventMatch } from '../marketing/p3-types';

/** What can start or wake a run. */
export const TRIGGER_KINDS = ['record.created', 'record.changed', 'segment.entered', 'segment.exited', 'form.submitted',
  'event.received', 'date.reached', 'manual'] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** One trigger of an automation; only the filters its kind uses are read. */
export interface TriggerSpec {
  id: string; kind: TriggerKind; object?: 'Contact' | 'Account' | 'Deal' | 'Activity';
  field?: string; from?: unknown; to?: unknown; segmentId?: string; formId?: string; match?: EventMatch;
  date?: { field: string; offsetDays: number; atMinute: number };
}

/** Every step type a graph may hold. `send_email` is registered by send-step.ts, the rest by steps.ts. */
export const STEP_TYPES = ['wait', 'wait_for_event', 'branch', 'send_email', 'set_field', 'create_task', 'create_deal', 'notify',
  'webhook', 'list_add', 'list_remove', 'sequence_enroll', 'sequence_exit', 'exit', 'send_text'] as const;
export type StepType = (typeof STEP_TYPES)[number];

/** One node of a graph. `next` for linear steps; `yes`/`no` for branch and wait_for_event. */
export interface Step { id: string; type: StepType; config: Record<string, unknown>; next?: string; yes?: string; no?: string }

/** A DAG of steps keyed by stable ids. `start` names the first step. Validated by versions.validateGraph. */
export interface AutomationGraph { start: string; steps: Record<string, Step> }

/** A fact that may start or wake runs. Inserted by emitSignal, matched later by the auto.signals job. */
export interface Signal {
  kind: TriggerKind; subjectType: 'Contact' | 'Deal' | 'Account'; subjectId: string; contactId?: string;
  payload: Record<string, unknown>; causedByRunId?: string; depth?: number; dedupeKey: string; at: Date;
}

/** Phase 7 (#42). Journey exits; the reply channel comes from Automation.ExitRules (Phase 6 SequenceExitRules shape). Missing means all off. */
export interface JourneyExits { reply: boolean; meeting: boolean; dealCreated: boolean; companyWide: boolean }
/** Phase 7 (#42). Send window in the contact's time zone (days 1 = Monday .. 7 = Sunday). */
export interface JourneyWindow { days: number[]; startMinute: number; endMinute: number }
/** Phase 7 (#42). Dates (YYYY-MM-DD, inclusive) when send steps wait. */
export interface PauseRange { from: string; to: string }
