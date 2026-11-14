/**
 * Phase 0 platform tools: search, comments, attachments, notifications, custom fields, API keys, webhooks.
 * Owned by package 0.9. Concatenated into TOOLS by src/mcp/tools.ts. Import helpers from ./tool-kit only.
 */
import { z } from 'zod';
import { invalid } from '../platform/errors';
import { search } from '../platform/search';
import * as collab from '../platform/collab';
import * as apiKeys from '../platform/api-keys';
import * as webhooks from '../integrations/webhooks';
import * as rec from '../platform/records';
import { CUSTOM_FIELD_KINDS } from '../platform/objects';
import { tool, type ToolDef } from './tool-kit';

/** Decoded size cap for upload_attachment (5 MB); the service allows more, but base64 over MCP should stay small. */
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const target = {
  targetType: z.string().describe('Object name of the record, e.g. "Account", "Project".'),
  targetId: z.string().describe('Id of the record.'),
};
const id = (what: string) => z.string().min(1).describe(`Id of the ${what}.`);
const limit = z.number().int().min(1).max(200).optional();

/** The custom field row for an object and API name, or VALIDATION when there is none. */
async function customFieldRow(ctx: Parameters<typeof rec.query>[0], object: string, apiName: string) {
  const r = await rec.query(ctx, 'CustomField', { where: [{ field: 'ObjectName', value: object }, { field: 'ApiName', value: apiName }], limit: 1 });
  if (!r.records[0]) throw invalid(`${object} has no custom field "${apiName}".`, 'Call list_custom_fields to see the defined fields.');
  return r.records[0];
}

export const PLATFORM_TOOLS: ToolDef[] = [
  // ── Read ──────────────────────────────────────────────────────────────────────────────────────────
  tool({
    name: 'search', title: 'Search', kind: 'read',
    input: { q: z.string().min(1).describe('Words to find. Each word matches the start of a word, so "quill" finds "Quillfeather".'), objects: z.array(z.string()).optional().describe('Limit to these object names, e.g. ["Account"].'), limit },
    description: 'Searches names and text of records you may see, across objects. Returns { results: [{ object, Id, Name }] } best match first. Use it to find an Id before calling other tools.',
    run: (ctx, a) => search(ctx, a.q, { objects: a.objects, limit: a.limit }),
  }),
  tool({
    name: 'list_comments', title: 'List comments', kind: 'read', input: { ...target, limit },
    description: 'Comments on one record, with authors and mentions. Returns { records, nextCursor }.',
    run: (ctx, a) => collab.listComments(ctx, { targetType: a.targetType, targetId: a.targetId }, { limit: a.limit }),
  }),
  tool({
    name: 'list_attachments', title: 'List attachments', kind: 'read', input: target,
    description: 'Files attached to one record: name, content type, size in bytes. File contents are not returned.',
    run: (ctx, a) => collab.listAttachments(ctx, { targetType: a.targetType, targetId: a.targetId }),
  }),
  tool({
    name: 'list_notifications', title: 'List notifications', kind: 'read',
    input: { unreadOnly: z.boolean().optional().describe('Only notifications not yet marked read.'), limit },
    description: 'The calling user\'s notifications (mentions, assignments), newest first. Default 50, at most 200.',
    run: (ctx, a) => collab.listNotifications(ctx, { unreadOnly: a.unreadOnly, limit: a.limit }),
  }),
  tool({
    name: 'list_custom_fields', title: 'List custom fields', kind: 'read',
    input: { object: z.string().optional().describe('Object name, e.g. "Account". Omit for all objects.') },
    description: 'Custom field definitions (API name, label, kind, picklist options). Values are set through create_record / update_record under Custom.',
    run: (ctx, a) => rec.query(ctx, 'CustomField', { where: a.object ? [{ field: 'ObjectName', value: a.object }] : [], orderBy: [{ field: 'ObjectName' }, { field: 'SortOrder' }], limit: 500 }),
  }),
  tool({
    name: 'list_api_keys', title: 'List API keys', kind: 'read', input: {},
    description: 'API keys with name, prefix, expiry, revocation and last use. Secrets are never shown after creation.',
    run: (ctx) => apiKeys.listApiKeys(ctx),
  }),
  tool({
    name: 'list_webhooks', title: 'List webhooks', kind: 'read', input: {},
    description: 'Webhook endpoints with URL, subscribed events and active flag. Secrets are never shown after creation.',
    run: (ctx) => rec.query(ctx, 'WebhookEndpoint', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 500 }),
  }),

  // ── Write ─────────────────────────────────────────────────────────────────────────────────────────
  tool({
    name: 'add_comment', title: 'Add a comment', kind: 'write',
    input: { ...target, body: z.string().min(1).describe('Comment text.'), mentions: z.array(z.string()).optional().describe('User Ids to notify.') },
    description: 'Adds a comment to a record. Mentioned users get a notification.',
    run: (ctx, a) => collab.addComment(ctx, { targetType: a.targetType, targetId: a.targetId, body: a.body, mentions: a.mentions }),
  }),
  tool({
    name: 'edit_comment', title: 'Edit a comment', kind: 'write', input: { id: id('comment'), body: z.string().min(1).describe('The new comment text.') },
    description: 'Replaces the text of your own comment.',
    run: (ctx, a) => collab.editComment(ctx, a.id, a.body),
  }),
  tool({
    name: 'upload_attachment', title: 'Attach a file', kind: 'write',
    input: {
      ...target, fileName: z.string().describe('File name with extension, no slashes.'), contentType: z.string().describe('MIME type, e.g. "text/plain", "application/pdf".'),
      contentBase64: z.string().describe('File content, base64 encoded. At most 5 MB once decoded.'),
    },
    description: 'Attaches a file to a record. Content is base64; refused over 5 MB decoded. Only common document and image types are accepted.',
    run: (ctx, a) => {
      const bytes = Buffer.from(a.contentBase64, 'base64');
      if (bytes.byteLength > MAX_UPLOAD_BYTES) throw invalid('The file is larger than 5 MB.', 'Attach a smaller file.');
      return collab.addAttachment(ctx, { targetType: a.targetType, targetId: a.targetId, fileName: a.fileName, contentType: a.contentType, bytes: new Uint8Array(bytes) });
    },
  }),
  tool({
    name: 'mark_notifications_read', title: 'Mark notifications read', kind: 'write',
    input: { ids: z.union([z.array(z.string()).min(1), z.literal('all')]).describe('Notification Ids, or "all".') },
    description: 'Marks your notifications read. Returns { updated }. Ids that are not yours are ignored.',
    run: (ctx, a) => collab.markNotificationsRead(ctx, a.ids),
  }),
  tool({
    name: 'define_custom_field', title: 'Define a custom field', kind: 'write',
    input: {
      object: z.string().describe('Object name, e.g. "Account".'), apiName: z.string().describe('Letters and digits starting with a capital, up to 40: "Tier".'),
      label: z.string().min(1), kind: z.enum(CUSTOM_FIELD_KINDS).describe('Kind cannot change later. Currency values are integer cents.'),
      options: z.array(z.string()).optional().describe('Picklist values (Picklist only).'), helpText: z.string().optional(), sortOrder: z.number().int().optional(),
    },
    description: 'Adds a custom field to an object. Needs permission to manage settings. The API name and kind are fixed once created.',
    run: (ctx, a) => rec.create(ctx, 'CustomField', {
      ObjectName: a.object, ApiName: a.apiName, Label: a.label, Kind: a.kind, Options: a.options ?? null, HelpText: a.helpText ?? null, SortOrder: a.sortOrder ?? 0,
    }),
  }),
  tool({
    name: 'update_custom_field', title: 'Update a custom field', kind: 'write',
    input: {
      object: z.string(), apiName: z.string(), label: z.string().min(1).optional(), options: z.array(z.string()).optional(),
      helpText: z.string().optional(), sortOrder: z.number().int().optional(), isActive: z.boolean().optional().describe('false hides the field.'),
    },
    description: 'Changes the label, picklist options, help text, order or active flag of a custom field. Kind and API name cannot change.',
    run: async (ctx, a) => {
      const cur = await customFieldRow(ctx, a.object, a.apiName);
      const patch: Record<string, unknown> = {};
      if (a.label !== undefined) patch.Label = a.label;
      if (a.options !== undefined) patch.Options = a.options;
      if (a.helpText !== undefined) patch.HelpText = a.helpText;
      if (a.sortOrder !== undefined) patch.SortOrder = a.sortOrder;
      if (a.isActive !== undefined) patch.IsActive = a.isActive;
      return rec.update(ctx, 'CustomField', cur.Id, patch);
    },
  }),
  tool({
    name: 'create_webhook', title: 'Create a webhook', kind: 'write',
    input: {
      name: z.string().min(1), url: z.string().describe('HTTPS endpoint that will receive signed POSTs.'),
      events: z.array(z.string()).min(1).describe('Event names such as "Account.created"; "*" for all.'), description: z.string().optional(),
    },
    description: 'Creates a webhook endpoint owned by you. Returns { endpoint, secret }; the signing secret is shown only this once.',
    run: (ctx, a) => webhooks.createWebhook(ctx, a),
  }),
  tool({
    name: 'update_webhook', title: 'Update a webhook', kind: 'write',
    input: { id: id('webhook'), name: z.string().optional(), url: z.string().optional(), events: z.array(z.string()).optional(), isActive: z.boolean().optional(), description: z.string().optional() },
    description: 'Changes a webhook. Only its owner can change URL, events or name; anyone with webhook access can switch it off (isActive false).',
    run: (ctx, a) => { const { id: wid, ...patch } = a; return webhooks.updateWebhook(ctx, wid, patch); },
  }),

  // ── Human decisions ───────────────────────────────────────────────────────────────────────────────
  tool({
    name: 'create_api_key', title: 'Create an API key', kind: 'human',
    input: { name: z.string().min(1).describe('What will use the key, e.g. "Zapier".'), userId: z.string().optional().describe('User the key acts as. Defaults to you; another user needs permission to manage users.'), expiresAt: z.string().optional().describe('ISO date-time in the future. Omit for no expiry.') },
    description: 'Creates an API key that acts with the user\'s permissions. A person must confirm. Returns { key, secret }; the secret is shown only once.',
    prepare: async (_ctx, a) => ({ action: 'Create API key', name: a.name, userId: a.userId ?? 'you', expiresAt: a.expiresAt ?? 'never' }),
    run: (ctx, a) => apiKeys.createApiKey(ctx, a),
  }),
  tool({
    name: 'revoke_api_key', title: 'Revoke an API key', kind: 'human', destructive: true, input: { id: id('API key') },
    description: 'Revokes an API key at once; systems using it stop working. A person must confirm. Cannot be undone.',
    prepare: async (ctx, a) => { const k = await rec.get(ctx, 'ApiKey', a.id); return { action: 'Revoke API key', Id: k.Id, Name: k.Name, Prefix: k.Prefix }; },
    run: (ctx, a) => apiKeys.revokeApiKey(ctx, a.id),
  }),
  tool({
    name: 'delete_comment', title: 'Delete a comment', kind: 'human', destructive: true, input: { id: id('comment') },
    description: 'Deletes a comment. A person must confirm.',
    prepare: async (ctx, a) => { const c = await rec.get(ctx, 'Comment', a.id); return { action: 'Delete comment', Id: c.Id, Name: c.Name }; },
    run: (ctx, a) => collab.deleteComment(ctx, a.id),
  }),
  tool({
    name: 'delete_attachment', title: 'Delete an attachment', kind: 'human', destructive: true, input: { id: id('attachment') },
    description: 'Deletes an attached file. A person must confirm.',
    prepare: async (ctx, a) => { const f = await rec.get(ctx, 'Attachment', a.id); return { action: 'Delete attachment', Id: f.Id, Name: f.Name }; },
    run: (ctx, a) => collab.deleteAttachment(ctx, a.id),
  }),
  tool({
    name: 'rotate_webhook_secret', title: 'Rotate a webhook secret', kind: 'human', input: { id: id('webhook') },
    description: 'Issues a new signing secret for your webhook; the old one stops working. A person must confirm. Returns { endpoint, secret }, shown only once.',
    prepare: async (ctx, a) => { const w = await rec.get(ctx, 'WebhookEndpoint', a.id); return { action: 'Rotate webhook secret', Id: w.Id, Name: w.Name, Url: w.Url }; },
    run: (ctx, a) => webhooks.rotateWebhookSecret(ctx, a.id),
  }),
  tool({
    name: 'delete_webhook', title: 'Delete a webhook', kind: 'human', destructive: true, input: { id: id('webhook') },
    description: 'Deletes a webhook endpoint; deliveries stop. A person must confirm.',
    prepare: async (ctx, a) => { const w = await rec.get(ctx, 'WebhookEndpoint', a.id); return { action: 'Delete webhook', Id: w.Id, Name: w.Name, Url: w.Url }; },
    run: (ctx, a) => webhooks.deleteWebhook(ctx, a.id),
  }),
];
