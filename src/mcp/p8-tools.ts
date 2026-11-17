/**
 * Phase 8 MCP tools. Packages add their tools here; every change is risk-marked.
 * Contract: docs/build/contract/crm-phase-8.md, "MCP tools".
 */
import { z } from 'zod';
import { prepareResend } from '../marketing/broadcast';
import { updateSendingDomain } from '../marketing/domains';
import { tool, type ToolDef } from './tool-kit';

const localPart = z.string().min(1).max(64).describe('The part before the @, such as hello or news. Letters, digits, dots, dashes and underscores.');

export const P8_TOOLS: ToolDef[] = [
  // P8.2 (#39, risk: the from address). No send happens, so no human step. Disable and remove are on the settings screen only.
  tool({
    name: 'update_sending_domain', title: 'Change a sending domain\'s sender identity', kind: 'write',
    description: 'Changes a Sending domain\'s from address (local part), from name, reply-to, allowed senders, warm-up plan and the DMARC stage '
      + 'the owner says is published. Fields left out stay as they are. Allowed senders replace the whole list; an email may send only from '
      + 'the from address or an allowed sender, and only on a Verified domain. The warm-up plan is the daily send limit per warm-up day '
      + '(whole numbers above 0); null returns to the default plan. Changing the DMARC stage restarts the clean month before the next step. '
      + 'This tool never disables, removes or sends. Needs "marketing.configure". Call query_records on SendingDomain first to find the Id.',
    input: {
      domainId: z.string().min(1).max(64).describe('Id of the Sending domain. Call query_records on SendingDomain first; names are not accepted here.'),
      fromLocalPart: localPart.optional().describe('Default from address local part, such as hello (sends as hello@the domain).'),
      fromName: z.string().min(1).max(120).optional().describe('Default from name shown to recipients, one line.'),
      replyTo: z.string().max(254).nullable().optional().describe('Default reply-to address; null removes it.'),
      allowedSenders: z.array(z.object({ localPart, name: z.string().max(120).optional().describe('From name for this sender.') })).max(50).optional()
        .describe('Every other address an email may send from on this domain. Replaces the list; [] leaves only the from address.'),
      warmupPlan: z.array(z.number().int().positive()).min(1).max(365).nullable().optional()
        .describe('Daily send limits by warm-up day, for example [50, 100, 250, 500]. null uses the default plan.'),
      dmarcStage: z.enum(['None', 'Quarantine', 'Reject']).optional().describe('The DMARC policy the owner has published in DNS (None means p=none).'),
    },
    run: (ctx, a) => updateSendingDomain(ctx, {
      domainId: a.domainId,
      ...(a.fromLocalPart !== undefined ? { fromLocalPart: a.fromLocalPart } : {}),
      ...(a.fromName !== undefined ? { fromName: a.fromName } : {}),
      ...(a.replyTo !== undefined ? { replyTo: a.replyTo } : {}),
      ...(a.allowedSenders !== undefined ? { allowedSenders: a.allowedSenders } : {}),
      ...(a.warmupPlan !== undefined ? { warmupPlan: a.warmupPlan } : {}),
      ...(a.dmarcStage !== undefined ? { dmarcStage: a.dmarcStage } : {}),
    }),
  }),
  // P8.3 (handoff item 2, risk: broadcast audience). Prepares a Draft only; scheduling and confirming stay a person's step.
  tool({
    name: 'prepare_resend', title: 'Prepare a resend to people who did not open', kind: 'write',
    description: 'Prepares a resend of a Sent email broadcast as a new Draft broadcast. At snapshot it goes only to the recipients of the original '
      + 'who were sent it, are not suppressed or unsubscribed since, and did not open it (rule NotOpened) or did not click it (NotClicked); '
      + 'bot and machine opens do not count. The content must differ: pass emailId for another email, or subject to copy the email with a '
      + 'new subject (the email and subject the original sent are refused). Allowed once per broadcast, at least 24 hours after it was sent. This tool '
      + 'never schedules or sends: a person reviews and schedules the draft, and every send still passes the send gate. '
      + 'Needs "marketing.edit". Call query_records on Broadcast (Status Sent) first to find the Id.',
    input: {
      broadcastId: z.string().min(1).max(64).describe('Id of the Sent email broadcast to resend. Call query_records on Broadcast first; names are not accepted here.'),
      rule: z.enum(['NotOpened', 'NotClicked']).describe('NotOpened: people with no human open or click. NotClicked: people with no human click.'),
      emailId: z.string().min(1).max(64).optional().describe('Id of a different marketing email to send. With subject, this email is copied with the new subject.'),
      subject: z.string().min(1).max(300).optional().describe('A new subject line. The email (emailId, else the one the original sent) is copied into a new email with it.'),
    },
    run: (ctx, a) => prepareResend(ctx, {
      broadcastId: a.broadcastId, rule: a.rule,
      ...(a.emailId !== undefined ? { emailId: a.emailId } : {}),
      ...(a.subject !== undefined ? { subject: a.subject } : {}),
    }),
  }),
];
