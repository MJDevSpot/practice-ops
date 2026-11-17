/** Types shared across the Phase 2 marketing packages (PM-owned). Changing one needs the PM. */
import type { EventMatch } from './p3-types';
import type { BLOCK_REASONS, DEFER_REASONS, MESSAGE_CLASSES, CHANNELS, SEQUENCE_KINDS } from './objects';

export type MessageClass = (typeof MESSAGE_CLASSES)[number];
export type ChannelName = (typeof CHANNELS)[number];
export type SequenceKind = (typeof SEQUENCE_KINDS)[number];
export type BlockReason = (typeof BLOCK_REASONS)[number];
export type DeferReason = (typeof DEFER_REASONS)[number];

/** Where a send came from. The gate reads exemptions from the stored row, never from the caller. */
export type SendSource =
  | { broadcastId: string }
  | { enrollmentId: string; stepNumber: number }
  | { test: true; emailId: string }
  | { operational: true; emailId: string; recordType: string; recordId: string }
  | { automationRunId: string; stepId: string }
  | { reply: true; inboundTextId: string }
  | { keyword: 'Help' | 'Stop' | 'Start'; inboundTextId: string }
  | { confirmation: true; consentEventId: string };

/** `medium` is Email when absent. For texts `address` is the E.164 number. */
export interface GateInput { source: SendSource; sendId?: string; contactId: string; address: string; channel: ChannelName; now: Date; medium?: 'Email' | 'Text' }

declare const gateBrand: unique symbol;
/** Opaque proof that the gate passed this exact (send, address, time). Only gate.ts constructs one. */
export type GateTicket = { readonly [gateBrand]: true; sendId: string; address: string; issuedAt: string };

export type GateDecision =
  | { outcome: 'send'; ticket: GateTicket }
  | { outcome: 'block'; reason: BlockReason; detail: string }
  | { outcome: 'defer'; reason: DeferReason; retryAt: Date };

export interface OutboundMessage {
  from: string; replyTo?: string; to: string; cc?: string[]; bcc?: string[]; subject: string; html?: string; text: string;
  headers: Record<string, string>; tags: Record<string, string>; threadId?: string; inReplyTo?: string;
}

export interface SegmentRule {
  all?: SegmentRule[]; any?: SegmentRule[]; not?: SegmentRule;
  field?: string; op?: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains' | 'isNull' | 'notNull'
    /** Phase 7 (#38), date fields only: `value` is `{ days }`; withinLast is the `days` up to now, olderThan is before that. */
    | 'withinLast' | 'olderThan'; value?: unknown;
  inList?: string;
  /** Phase 7 (#38): a live member of another segment (as of its last refresh). A segment that reaches itself is refused on save. */
  inSegment?: string;
  /** Phase 7 (#38): opted out of all marketing, or of one subscription type (an all-marketing opt-out counts for every type). */
  subscription?: { state: 'optedOut'; typeId?: string };
  /** Phase 7 (#38): has a live run (Active or Waiting) of this journey. */
  inJourney?: string;
  /** Phase 7 (#38): has a live enrolment (Active or Paused) in this sequence. */
  inSequence?: string;
  engagement?: { kind: 'opened' | 'clicked' | 'sent' | 'none'; days: number; emailId?: string };
  /** Phase 3 (3.6): at least `minCount` matching web events in the last `days` days (bots never count). */
  web?: { match: EventMatch; minCount: number; days: number };
  /** Phase 3 (3.6): a score dimension compared with a value, or a score label; blank modelId means the default model. */
  score?: { modelId?: string; dimension: 'fit' | 'engagement'; op: 'gte' | 'lt'; value: number } | { modelId?: string; label: string };
}

export type BlockType = 'text' | 'heading' | 'image' | 'button' | 'columns' | 'divider' | 'spacer' | 'social' | 'video' | 'section' | 'html' | 'footer';
export interface Block {
  type: BlockType;
  props: Record<string, unknown>;
  /** Overrides applied below the mobile breakpoint. */
  mobile?: Record<string, unknown>;
  /** columns: one list of block ids per column. */
  columns?: string[][];
  /** Legacy: show only to contacts in this segment (or hide with `hideFor`); read as `visibility` (Phase 7). */
  showFor?: string; hideFor?: string;
  /** Phase 7 (#35): show or hide by audience. */
  visibility?: BlockVisibility;
  /** Phase 7 (#35): alternative props, ordered, first match wins; otherwise the block's own props. */
  variants?: BlockVariant[];
}
/** The stored email: a flat map of typed blocks plus the order of top-level blocks. */
export interface BlockDocument {
  version: 1; root: string[]; blocks: Record<string, Block>;
  /** Phase 7 (#35): smart subject, first match wins; otherwise the email's subject. */
  subjectVariants?: SubjectVariant[];
}

/** Phase 7 (#35). Who a content rule matches. Empty arrays never match. Membership is read at send time, never recomputed. */
export interface AudienceRule { segmentIds?: string[]; listIds?: string[]; lifecycleStages?: string[] }
export interface BlockVisibility { show?: AudienceRule; hide?: AudienceRule }
export interface BlockVariant { key: string; when: AudienceRule; props: Record<string, unknown> }
export interface SubjectVariant { key: string; when: AudienceRule; subject: string; previewText?: string }

/** Phase 7 (#36). A personalisation token and where the picker shows it. */
export type TokenPath = `${'contact' | 'account' | 'deal' | 'sender'}.${string}`;
export interface TokenDef { path: TokenPath; label: string; group: 'Contact' | 'Company' | 'Deal' | 'Sender'; custom: boolean }

export interface SendWindow { days: number[]; startMinute: number; endMinute: number }
export interface AbVariant { key: string; subject?: string; fromName?: string; emailVersionId?: string }
export interface AbTest { variants: AbVariant[]; samplePercent: number; waitMinutes: number }
export interface StepInput {
  stepNumber: number; type: 'AutoEmail' | 'ManualEmail' | 'Task' | 'LinkedInTask'; delayMinutes: number;
  emailId?: string; subject?: string; body?: string; taskTitle?: string; variants?: AbVariant[]; isActive?: boolean;
}
/** DNS lookup seam (tests inject fixtures; production uses DNS over HTTPS). */
export type DnsResolver = (name: string, type: 'TXT' | 'CNAME' | 'MX', signal?: AbortSignal) => Promise<string[]>;
/** An SNS HTTP POST body as AWS sends it. */
export interface SnsEnvelope {
  Type: 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation'; MessageId: string; TopicArn: string; Message: string;
  Timestamp: string; SignatureVersion: '1' | '2'; Signature: string; SigningCertURL: string; Subject?: string; SubscribeURL?: string; Token?: string;
}
export interface CheckResult { code: string; level: 'error' | 'warning'; message: string; blockId?: string }
