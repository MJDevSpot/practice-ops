/** Board tools: the internal kanban. Concatenated into TOOLS by src/mcp/tools.ts. */
import { z } from 'zod';
import * as board from '../domain/board';
import { date, ref, tool, type ToolDef } from './tool-kit';

const fields = {
  description: z.string().nullable().optional().describe('Longer notes. Shown as plain text. null clears it.'),
  assignee: ref('The person who owns the card').nullable().optional().describe('A user Id or name. null unassigns.'),
  dueDate: date('Due date').nullable().optional(),
  priority: z.enum(['Low', 'Normal', 'High', 'Urgent']).optional(),
  labels: z.array(z.string()).nullable().optional().describe('The full list of labels, e.g. ["Client", "Sales"]. Replaces the current list.'),
  checklist: z.array(z.object({ text: z.string(), done: z.boolean() })).nullable().optional().describe('The full checklist. Replaces the current one.'),
};

export const BOARD_TOOLS: ToolDef[] = [
  tool({
    name: 'get_board', title: 'Get the board', kind: 'read', input: { board: ref('Board').optional().describe('Omit for the default board.') },
    description: 'The kanban board: columns in order with their cards (title, number, assignee, due date, priority, labels, checklist, links, comment count), WIP limits and rules. Archived cards are left out. Call this first to get column and card Ids.',
    run: (ctx, a) => board.boardView(ctx, a.board),
  }),
  tool({
    name: 'create_card', title: 'Create a card', kind: 'write',
    input: {
      title: z.string().min(1), board: ref('Board').optional().describe('Omit for the default board.'),
      column: ref('Column').optional().describe('Omit for the first column (Inbox).'),
      position: z.enum(['top', 'bottom']).optional().describe('Where in the column. Default top.'), ...fields,
    },
    description: 'Adds a card to the board. It is marked as created by an agent. Returns warnings when a column goes over its WIP limit; the card is still added.',
    run: (ctx, a) => board.createCard(ctx, a),
  }),
  tool({
    name: 'update_card', title: 'Update a card', kind: 'write', input: { card: ref('Card (Id, C-0001 number or title)'), title: z.string().min(1).optional(), ...fields },
    description: 'Changes the fields you pass on one card; the rest stay. To move it, use move_card.',
    run: (ctx, a) => board.updateCard(ctx, a),
  }),
  tool({
    name: 'move_card', title: 'Move a card', kind: 'write',
    input: {
      card: ref('Card'), column: ref('Column to move to'),
      afterCard: ref('Card that will sit directly above it').optional(), beforeCard: ref('Card that will sit directly below it').optional(),
    },
    description: 'Moves a card to a column and position. With neither afterCard nor beforeCard it goes to the bottom. Moving into a done column marks it completed. A WIP limit gives a warning, never a refusal.',
    run: (ctx, a) => board.moveCard(ctx, a),
  }),
  tool({
    name: 'add_card_comment', title: 'Comment on a card', kind: 'write', input: { card: ref('Card'), body: z.string().min(1).describe('The comment text') },
    description: 'Adds a comment to a card, recorded as from you through the agent.',
    run: (ctx, a) => board.addCardComment(ctx, a),
  }),
  tool({
    name: 'link_card', title: 'Link a card', kind: 'write',
    input: {
      card: ref('Card'), targetType: z.enum(['Account', 'Contract', 'Project', 'ProjectTask', 'Url']),
      target: ref('The record to link').optional().describe('Required unless targetType is Url.'),
      url: z.string().optional().describe('For targetType Url: an address starting with https://.'), title: z.string().optional(),
    },
    description: 'Links a card to an account, contract, project or task you can see, or to a web address. Linking a task lets the board move the card to Done when the task is done. Linking twice returns the existing link.',
    run: (ctx, a) => board.linkCard(ctx, a),
  }),
  tool({
    name: 'archive_card', title: 'Archive a card', kind: 'write', input: { card: ref('Card'), restore: z.boolean().optional().describe('True brings an archived card back.') },
    description: 'Takes a card off the board while keeping its history. Reversible: call again with restore: true.',
    run: (ctx, a) => board.archiveCard(ctx, a),
  }),
];
