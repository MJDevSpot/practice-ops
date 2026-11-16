/** Client visibility tools. Concatenated into TOOLS by src/mcp/tools.ts. */
import { z } from 'zod';
import * as clientView from '../domain/client-view';
import * as portalAccess from '../domain/portal-access';
import { ref, tool, type ToolDef } from './tool-kit';

const wording = {
  clientTitle: z.string().optional().describe('What the client reads instead of the task name. Omit to keep what is set.'),
  clientDescription: z.string().optional().describe('What the client reads. The internal description is never shown.'),
};

export const CLIENT_TOOLS: ToolDef[] = [
  tool({
    name: 'get_client_view', title: 'Client view of a project', kind: 'read', input: { project: ref('Project') },
    description: 'Exactly what a client can see of a project: only tasks a person has shared, in the client projection (title, description, status, waiting on you, dates). Internal tasks, hours, cost and assignees are never in it.',
    run: (ctx, a) => clientView.clientView(ctx, a.project),
  }),
  tool({
    name: 'share_task_with_client', title: 'Share a task with the client', kind: 'human', input: { task: ref('Task'), ...wording },
    description: 'Makes one task visible to the client. Tasks are internal by default. Propose it; a person must confirm, because it changes what someone outside Example Co can read.',
    prepare: (ctx, a) => clientView.sharePreview(ctx, a),
    run: (ctx, a) => clientView.shareTask(ctx, a),
  }),
  tool({
    name: 'unshare_task', title: 'Stop sharing a task', kind: 'write', input: { task: ref('Task') },
    description: 'Makes a shared task internal again. Its client wording is kept.',
    run: (ctx, a) => clientView.unshareTask(ctx, a.task),
  }),
  tool({
    name: 'list_portal_access', title: 'Portal access for a project', kind: 'read', input: { project: ref('Project') },
    description: 'The client contacts on a project\'s account, and which of them can sign in to the client portal for it.',
    run: (ctx, a) => portalAccess.listPortalAccess(ctx, a.project),
  }),
  tool({
    name: 'grant_portal_access', title: 'Give a client portal access', kind: 'human', input: { contact: z.string().describe('Contact Id'), project: ref('Project') },
    description: 'Lets one client contact sign in to the client portal for one project. They see only shared tasks and the agreement without prices. A person must confirm.',
    prepare: (ctx, a) => portalAccess.portalAccessPreview(ctx, a),
    run: (ctx, a) => portalAccess.grantPortalAccess(ctx, a),
  }),
  tool({
    name: 'revoke_portal_access', title: 'Remove portal access', kind: 'write', input: { contact: z.string().describe('Contact Id'), project: ref('Project') },
    description: 'Ends a contact\'s portal access to a project at once.',
    run: (ctx, a) => portalAccess.revokePortalAccess(ctx, a),
  }),
];
