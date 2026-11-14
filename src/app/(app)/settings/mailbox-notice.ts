/** What the connect flow reported when it sent the user back here, in plain words. Null when there is nothing to say. */
export function mailboxNotice(result?: { outcome: string; code?: string }): { ok: boolean; text: string } | null {
  if (!result) return null;
  if (result.outcome === 'connected') return { ok: true, text: 'Mailbox connected. The first sync starts within a few minutes and covers the last 90 days.' };
  if (result.outcome === 'cancelled') return { ok: false, text: 'The Google sign-in was cancelled, so nothing was connected.' };
  const why: Record<string, string> = {
    CONFLICT: 'That mailbox is already connected by another user. Ask them to disconnect it first.',
    UNAUTHENTICATED: 'The sign-in took too long or was started by someone else. Start again.',
    VALIDATION: 'Google did not accept the sign-in, or it could not be saved. Start again; if it happens twice, tell whoever looks after Practice Ops.',
    UNAVAILABLE: 'Google could not be reached. Try again in a few minutes.',
  };
  return { ok: false, text: why[result.code ?? ''] ?? `The mailbox could not be connected${result.code ? ` (${result.code})` : ''}. Start again; if it happens twice, tell whoever looks after Practice Ops.` };
}
