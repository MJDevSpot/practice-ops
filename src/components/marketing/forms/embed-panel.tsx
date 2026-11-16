'use client';

import { Copy } from 'lucide-react';
import { useState } from 'react';
import { Button, Card } from '@/components/ui';

function Snippet({ label, code }: { label: string; code: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setDone(true);
      setTimeout(() => setDone(false), 2000);
    } catch {
      setDone(false);
    }
  };
  return (
    <div className="mb-3">
      <div className="mb-1 flex items-center justify-between">
        <span className="label mb-0">{label}</span>
        <Button size="sm" onClick={copy}><Copy size={14} /> {done ? 'Copied' : 'Copy'}</Button>
      </div>
      <pre className="overflow-x-auto rounded-md border border-rule bg-ink/[0.04] p-3 text-[13px]"><code>{code}</code></pre>
    </div>
  );
}

/** The script and iframe snippets with copy buttons, and the hosted link. */
export function EmbedPanel({ script, iframe, hostedUrl, live, baseMissing }: { script: string; iframe: string; hostedUrl: string; live: boolean; baseMissing: boolean }) {
  return (
    <section aria-labelledby="embed-h" className="mb-10">
      <h2 id="embed-h" className="mb-3 text-[22px] text-ink">Embed code</h2>
      <Card className="p-4">
        {!live && <p className="mb-3 text-[15px] text-ink-soft">The form is not live yet. These work once it is published.</p>}
        {baseMissing && <p className="mb-3 text-[15px] text-ink-soft">No public address is set up yet, so the links below are relative. Set the links address in marketing settings first.</p>}
        <Snippet label="Script tag" code={script} />
        <Snippet label="Iframe" code={iframe} />
        <Snippet label="Hosted link" code={hostedUrl} />
      </Card>
    </section>
  );
}
