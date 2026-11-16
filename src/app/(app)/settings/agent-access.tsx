'use client';

import { useState } from 'react';
import { Button, Card } from '@/components/ui';

/** The MCP server address for connecting an AI agent, with how to sign in. Shown to every signed-in user. */
export function AgentAccessSection({ url, canKeys }: { url: string; canKeys: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard?.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <section>
      <h2 className="text-[19px] text-ink">Connect an AI agent</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Add this address as a custom connector (MCP server) in Claude or another agent. The agent acts as you, with your permissions, and everything it does is in the audit log.</p>
      <Card className="p-5">
        <label className="label" htmlFor="mcp-url">MCP server address</label>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <input id="mcp-url" readOnly value={url} onFocus={(e) => e.currentTarget.select()} className="field num min-w-0 flex-1" />
          <Button variant="secondary" onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>
        </div>
        <ul className="mt-3 grid gap-1 text-[14px] text-ink-soft">
          <li><span className="font-semibold text-ink">Sign-in:</span> the agent opens a Practice Ops sign-in page the first time and you approve it. No key to paste.</li>
          <li><span className="font-semibold text-ink">API keys</span> are for the REST API, not for this address.{canKeys ? ' Create one below.' : ''}</li>
        </ul>
      </Card>
    </section>
  );
}
