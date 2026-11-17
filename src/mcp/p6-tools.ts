/**
 * Phase 6 MCP tools (package 6.D): an agent may open a data deletion or export request and read its status; confirming
 * an erase is a decision a person makes on a screen and has no tool.
 */
import { z } from 'zod';
import { getRequest, openRequest } from '../ops/privacy';
import { tool, type ToolDef } from './tool-kit';

const id = (what: string, first: string) => z.string().min(1).max(64).describe(`Id of the ${what}. Call ${first} first to find it; names are not accepted here.`);

export const P6_TOOLS: ToolDef[] = [
  tool({
    name: 'open_data_request', title: 'Open a data deletion or export request', kind: 'write',
    description: 'Opens a Pending request to erase or export everything Practice Ops holds about one contact, and returns how many rows each object '
      + 'holds for them (counts only). An Erase request does nothing until a person with "Confirm a data deletion request" confirms it on the '
      + 'Privacy screen; no tool can confirm it. An Export is built from the Privacy screen. Needs "Open data deletion and export requests". '
      + 'Call query_records on Contact first to find the contact Id.',
    input: { kind: z.enum(['Erase', 'Export']).describe('Erase: remove the person\'s data (consent and suppression records are kept). Export: a JSON copy of it.'), contactId: id('contact', 'query_records') },
    run: (ctx, a) => openRequest(ctx, { kind: a.kind, contactId: a.contactId }),
  }),
  tool({
    name: 'get_data_request', title: 'Read a data request', kind: 'read',
    description: 'Returns a data deletion or export request\'s kind, status (Pending, Confirmed, Running, Done, Failed, Cancelled) and rows per object. '
      + 'Counts only, never the person\'s data. Needs "Open data deletion and export requests". Call open_data_request first to get an Id.',
    input: { id: id('data request', 'open_data_request') },
    run: (ctx, a) => getRequest(ctx, a.id),
  }),
];
