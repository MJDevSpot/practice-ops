import type { JourneyExits, JourneyWindow, PauseRange, TriggerSpec } from '../../automation/types';
import type { SettingsPatch } from './ops';

/** What the journey settings screen edits: exits, send days and hours, pause dates, leaving, suppression. Pure, so the patch it builds can be tested. */
export interface JourneySettingsState {
  exits: JourneyExits;
  onReply: 'email' | 'text' | 'any';
  /** P8.5: which replies count. Missing leaves the stored value alone. */
  replyMatch?: 'Thread' | 'AnyInbound';
  window: JourneyWindow | null;
  pauses: PauseRange[];
  leaveWhenNoLongerMatching: boolean;
  suppressionListIds: string[];
  suppressionSegmentIds: string[];
}

/** Monday is 1, matching the service. */
export const WEEKDAYS: [number, string][] = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']];
/** Weekdays, 9 am to 5 pm: what "send only on working days" starts as. */
export const DEFAULT_WINDOW: JourneyWindow = { days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1020 };

/** Leaving when no longer matching only means something when people entered by joining a segment. */
export const isSegmentTriggered = (triggers: TriggerSpec[]): boolean => triggers.some((t) => t.kind === 'segment.entered');

/** "9 am", "12 pm", "midnight" for a whole hour given in minutes after midnight (0 to 1440). */
export function hourLabel(minute: number): string {
  const h = Math.round(minute / 60);
  if (h === 0 || h === 24) return 'midnight';
  if (h === 12) return 'noon';
  return h < 12 ? `${h} am` : `${h - 12} pm`;
}

/** The settings patch for the service. Clearing a window or all pauses sends null; the single suppression pickers are retired in favour of the lists. */
export function journeySettingsPatch(s: JourneySettingsState, triggers?: TriggerSpec[]): SettingsPatch {
  return {
    exits: { ...s.exits },
    exitRules: { onReply: s.onReply },
    ...(s.replyMatch ? { replyMatch: s.replyMatch } : {}),
    window: s.window ? { days: [...s.window.days], startMinute: s.window.startMinute, endMinute: s.window.endMinute } : null,
    pauseDates: s.pauses.length ? s.pauses.map((p) => ({ from: p.from, to: p.to })) : null,
    leaveWhenNoLongerMatching: triggers && !isSegmentTriggered(triggers) ? false : s.leaveWhenNoLongerMatching,
    suppressionListIds: s.suppressionListIds.length ? [...s.suppressionListIds] : null,
    suppressionSegmentIds: s.suppressionSegmentIds.length ? [...s.suppressionSegmentIds] : null,
    suppressionListId: null,
    suppressionSegmentId: null,
  };
}
