/** The outbound email channel interface and the only path to a provider (package 2.1). */
import type { Ctx } from '../../platform/context';
import { assertTicket } from '../../marketing/gate';
import type { ChannelName, GateTicket, OutboundMessage } from '../../marketing/types';
import { sandboxRedirect } from './sandbox';

/** A provider that accepts one message. Implementations: SES (2.1), fake (2.1), Gmail (2.G). */
export interface EmailChannel {
  name: ChannelName;
  send(msg: OutboundMessage): Promise<{ providerMessageId: string; threadId?: string }>;
}

/**
 * The only path to a provider: checks the gate ticket for (sendId, address) and its age (assertTicket), applies the
 * sandbox redirect outside production, then calls the channel. Never called with a message the gate has not passed.
 */
export async function deliver(ctx: Ctx, ticket: GateTicket, sendId: string, channel: EmailChannel, msg: OutboundMessage): Promise<{ providerMessageId: string; threadId?: string; redirected: boolean }> {
  assertTicket(ticket, sendId, msg.to, ctx.now);
  const r = sandboxRedirect({ ...msg, tags: { ...msg.tags, send_id: sendId } });
  const sent = await channel.send(r.msg);
  return { ...sent, redirected: r.redirected };
}
