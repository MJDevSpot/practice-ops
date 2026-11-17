'use client';

import { useSyncExternalStore } from 'react';

export const PRIORITIES = ['Low', 'Normal', 'High', 'Urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface LinkItem { Id: string; TargetType: string; TargetId: string | null; Title: string | null; Url: string | null; href: string | null; visible: boolean; projectId?: string | null }
export interface ChecklistEntry { text: string; done: boolean }
export interface CardData {
  Id: string; Name: string; CardNumber: number | string; Description: string | null; ColumnId: string; AssigneeId: string | null; AssigneeName: string | null;
  DueDate: string | null; Priority: Priority; Labels: string[] | null; Checklist: ChecklistEntry[] | null; CompletedDate: string | null;
  Source: string; links: LinkItem[]; commentCount: number;
}
export interface ColumnData { Id: string; Name: string; SortOrder: number; WipLimit: number | null; IsDoneColumn: boolean; count: number; overLimit: boolean; cards: CardData[] }
export interface BoardViewData {
  board: { Id: string; Name: string; Description: string | null };
  boards: { Id: string; Name: string; IsDefault: boolean }[];
  columns: ColumnData[];
  people: { Id: string; Name: string }[];
  projects: { Id: string; Name: string }[];
  labelOptions: string[];
  can: { editCards: boolean; configure: boolean };
}

export const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink';
export const FIELD = `h-9 rounded-md border border-rule bg-surface px-2 text-[15px] text-ink disabled:opacity-60 ${FOCUS}`;

const noop = () => () => {};
function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/** Today in the viewer's own time zone. Empty during the server render so the two renders never disagree. */
export function useToday(): string {
  return useSyncExternalStore(noop, localToday, () => '');
}

export function fmtDue(d: string): string {
  return new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
