/** Phase 6 shared types (PM, wave 0). */
import type { Ctx } from '../platform/context';

/** What identifies one person across tables. Emails are lower-cased; phones are E.164. Never logged or audited. */
export interface PersonKeys { contactId: string; emails: string[]; phones: string[]; names: string[] }

/** How one object's rows for a person are handled by an erase. `keep` rows are the legal record and stay. */
export interface PersonHandler {
  object: string;
  mode: 'delete' | 'anonymise' | 'keep' | 'none';
  /** Required for `keep` and `none` (an object the drift test lists that holds no person data). */
  reason?: string;
  find(ctx: Ctx, p: PersonKeys): Promise<string[]>;
  erase(ctx: Ctx, ids: string[], p: PersonKeys): Promise<number>;
  export(ctx: Ctx, ids: string[]): Promise<Record<string, unknown>[]>;
}

export interface RollupRow {
  key: string; day?: string; medium?: string;
  sent: number; delivered: number; opened: number; clicked: number; bounced: number; complained: number; unsubscribed: number; replied: number; failed: number;
}

export type OperationalEventKind = 'BroadcastPaused' | 'DomainVerifyFailed' | 'MailboxNeedsAttention';
