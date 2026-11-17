'use client';

import Link from 'next/link';
import { useEffect, useRef, useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, cx } from '@/components/ui';
import type { Block } from '@/marketing/types';
import { getBrandKitAction, listAssetsAction, uploadAssetAction, validateBlockAction } from '@/app/(app)/marketing/templates/actions';
import { AudienceSection } from './audience';
export { BrandKitPanel } from './brand-kit';
export { AudienceSection, SmartSubject } from './audience';

type Props = Record<string, unknown>;
type Kind = 'text' | 'number' | 'select' | 'color' | 'textarea';
interface FieldDef { key: string; label: string; kind: Kind; options?: [string, string][]; hint?: string; numeric?: boolean }

const ALIGN: [string, string][] = [['', 'Default'], ['left', 'Left'], ['center', 'Center'], ['right', 'Right']];

const FIELDS: Partial<Record<Block['type'], FieldDef[]>> = {
  heading: [
    { key: 'text', label: 'Heading text', kind: 'text' },
    { key: 'level', label: 'Level', kind: 'select', numeric: true, options: [['1', 'Heading 1'], ['2', 'Heading 2'], ['3', 'Heading 3']] },
    { key: 'align', label: 'Alignment', kind: 'select', options: ALIGN },
    { key: 'color', label: 'Colour', kind: 'color' },
  ],
  text: [{ key: 'align', label: 'Alignment', kind: 'select', options: ALIGN }, { key: 'color', label: 'Colour', kind: 'color' }],
  button: [
    { key: 'label', label: 'Label', kind: 'text' },
    { key: 'href', label: 'Link (https, mailto or tel)', kind: 'text' },
    { key: 'background', label: 'Background', kind: 'color' },
    { key: 'color', label: 'Text colour', kind: 'color' },
    { key: 'radius', label: 'Corner radius (px)', kind: 'number', numeric: true },
    { key: 'align', label: 'Alignment', kind: 'select', options: ALIGN },
  ],
  spacer: [{ key: 'height', label: 'Height (px, 0 to 400)', kind: 'number', numeric: true }],
  divider: [{ key: 'color', label: 'Colour', kind: 'color' }],
  video: [
    { key: 'thumbnail', label: 'Thumbnail image URL (https)', kind: 'text' },
    { key: 'href', label: 'Video link', kind: 'text' },
    { key: 'alt', label: 'Alt text', kind: 'text' },
  ],
  image: [
    { key: 'alt', label: 'Alt text', kind: 'text', hint: 'Required. Describe the image for people who cannot see it.' },
    { key: 'width', label: 'Width (px)', kind: 'number', numeric: true },
    { key: 'href', label: 'Link when clicked', kind: 'text' },
  ],
  html: [{ key: 'html', label: 'Raw HTML', kind: 'textarea' }],
};

function Field({ id, def, value, onSet, error }: { id: string; def: FieldDef; value: unknown; onSet: (v: unknown) => void; error?: string }) {
  const v = value == null ? '' : String(value);
  const conv = (s: string): unknown => (s === '' ? undefined : def.numeric ? Number(s) : s);
  return (
    <div>
      <label className="label" htmlFor={id}>{def.label}</label>
      {def.kind === 'select' ? (
        <select id={id} className="field" value={v} onChange={(e) => onSet(conv(e.target.value))}>{(def.options ?? []).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
      ) : def.kind === 'textarea' ? (
        <textarea id={id} className="field min-h-40 font-mono text-[13px]" value={v} onChange={(e) => onSet(e.target.value)} spellCheck={false} />
      ) : def.kind === 'color' ? (
        <div className="flex gap-2">
          <input id={id} type="color" className="h-10 w-12 rounded-md border border-rule" value={/^#[0-9a-f]{6}$/i.test(v) ? v : '#000000'} onChange={(e) => onSet(e.target.value)} aria-label={def.label} />
          <input className="field" value={v} placeholder="#rrggbb" onChange={(e) => onSet(conv(e.target.value))} aria-label={`${def.label} value`} />
        </div>
      ) : (
        <input id={id} className="field" type={def.kind === 'number' ? 'number' : 'text'} value={v} onChange={(e) => onSet(conv(e.target.value))} autoComplete="off" />
      )}
      {def.hint && !error && <p className="mt-1 text-[13px] text-ink-soft">{def.hint}</p>}
      {error && <p role="alert" className="mt-1 text-[13px] text-signal">{error}</p>}
    </div>
  );
}

/** Image chooser: pick an uploaded image or upload a new one (PNG, JPEG, GIF or WebP, 1 MB max). Reports the asset id and its alt text. */
export function AssetPicker({ value, onPick }: { value?: string; onPick: (asset: { id: string; url: string; alt: string }) => void }) {
  const act = useAct();
  const [assets, setAssets] = useState<{ id: string; name: string; alt: string; url: string }[]>([]);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const load = () => start(async () => { const r = await act(listAssetsAction()); if (r) setAssets(r); });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, []);
  const upload = (f: File | undefined) => {
    if (!f) return;
    if (f.size > 1024 * 1024) { setError('That image is larger than 1 MB. Resize or compress it and try again.'); return; }
    setError(null);
    const form = new FormData();
    form.set('file', f);
    start(async () => {
      const r = await act(uploadAssetAction(form), 'Image uploaded');
      if (r) { onPick({ id: r.id, url: r.url, alt: '' }); load(); }
    });
  };
  return (
    <div>
      <span className="label">Image</span>
      <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" aria-label="Upload an image" disabled={pending} onChange={(e) => upload(e.target.files?.[0])} className="block w-full text-[14px]" />
      {error && <p role="alert" className="mt-1 text-[13px] text-signal">{error}</p>}
      <ul className="mt-2 grid grid-cols-4 gap-2" aria-label="Uploaded images">
        {assets.map((a) => (
          <li key={a.id}>
            <button type="button" onClick={() => onPick({ id: a.id, url: a.url, alt: a.alt })} aria-pressed={value === a.id} title={a.name}
              className={cx('block aspect-square w-full overflow-hidden rounded-md border bg-surface', value === a.id ? 'border-ink ring-2 ring-ink/30' : 'border-rule hover:border-ink/40')}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={a.url} alt={a.alt || a.name} className="size-full object-cover" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

type SocialLink = { network: string; href: string; label?: string };

function SocialLinks({ links, onSet }: { links: SocialLink[]; onSet: (l: SocialLink[]) => void }) {
  const patch = (i: number, p: Partial<SocialLink>) => onSet(links.map((l, j) => (j === i ? { ...l, ...p } : l)));
  return (
    <div className="space-y-2">
      {links.map((l, i) => (
        <div key={i} className="grid grid-cols-[1fr_2fr_auto] gap-2">
          <input className="field" aria-label={`Network ${i + 1}`} placeholder="Network" value={l.network} onChange={(e) => patch(i, { network: e.target.value })} />
          <input className="field" aria-label={`Link ${i + 1}`} placeholder="https://" value={l.href} onChange={(e) => patch(i, { href: e.target.value })} />
          <Button variant="ghost" size="sm" onClick={() => onSet(links.filter((_, j) => j !== i))}>Remove</Button>
        </div>
      ))}
      <Button size="sm" onClick={() => onSet([...links, { network: '', href: 'https://' }])}>Add link</Button>
    </div>
  );
}

/** Footer block: the brand kit values, read-only, with a link to edit them. */
function FooterInfo() {
  const [kit, setKit] = useState<Record<string, string | null> | null>(null);
  useEffect(() => { getBrandKitAction().then((r) => { if (r.ok) setKit(r.data as Record<string, string | null>); }); }, []);
  return (
    <div className="space-y-2 text-[14px]">
      <p className="text-ink-soft">The footer comes from the brand kit. Change it there.</p>
      <dl className="space-y-1">
        <div><dt className="label">Company</dt><dd>{kit?.CompanyName ?? '…'}</dd></div>
        <div><dt className="label">Postal address</dt><dd className="whitespace-pre-line">{kit ? (kit.PostalAddress || 'Not set. Marketing emails cannot be sent until it is.') : '…'}</dd></div>
        <div><dt className="label">Footer text</dt><dd className="whitespace-pre-line">{kit?.FooterText || 'None'}</dd></div>
      </dl>
      <Link href="/marketing/templates?brand=1" className="font-semibold underline">Edit the brand kit</Link>
    </div>
  );
}

/**
 * Inspector for the selected block, with desktop and mobile tabs (mobile edits go to the block's `mobile` overrides).
 * Every change calls onChange with the whole updated block. Props are checked with the block schema on the server
 * and the errors are shown inline.
 */
export function InspectorPanel({ block, onChange }: { block: Block | null; onChange: (block: Block) => void }) {
  const [tab, setTab] = useState<'desktop' | 'mobile'>('desktop');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const seq = useRef(0);
  const sig = block ? JSON.stringify([block.type, block.props]) : '';
  useEffect(() => {
    if (!block) return;
    const n = ++seq.current;
    const t = setTimeout(async () => {
      const r = await validateBlockAction(block.type, block.props);
      if (n !== seq.current || !r.ok) return;
      const m: Record<string, string> = {};
      for (const e of (r.data as { errors: { path: string; message: string }[] }).errors) m[e.path || '_'] = e.message;
      setErrors(m);
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  if (!block) return <p className="p-4 text-[14px] text-ink-soft">Select a block to edit it.</p>;
  const mobile = tab === 'mobile';
  const bag: Props = (mobile ? block.mobile : block.props) ?? {};
  const set = (key: string, v: unknown) => {
    const next: Props = { ...bag };
    if (v === undefined) delete next[key]; else next[key] = v;
    onChange(mobile ? { ...block, mobile: next } : { ...block, props: next });
  };
  const defs = FIELDS[block.type] ?? [];
  const links = Array.isArray(bag.links) ? (bag.links as SocialLink[]) : [];
  const count = Math.max(2, Math.min(3, block.columns?.length ?? 2));
  const setCount = (n: number) => {
    const cols = [...(block.columns ?? [[], []])];
    while (cols.length < n) cols.push([]);
    while (cols.length > n) { const x = cols.pop()!; cols[cols.length - 1] = [...cols[cols.length - 1]!, ...x]; }
    onChange({ ...block, columns: cols });
  };
  return (
    <div className="space-y-4 p-4">
      <h2 className="font-display text-[16px] font-extrabold capitalize">{block.type} block</h2>
      <div role="tablist" aria-label="Edit for" className="flex gap-1 border-b border-rule">
        {(['desktop', 'mobile'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}
            className={cx('-mb-px border-b-2 px-3 py-1.5 text-[14px] font-semibold capitalize', tab === t ? 'border-ink text-ink' : 'border-transparent text-ink-soft')}>{t}</button>
        ))}
      </div>
      {mobile && <p className="text-[13px] text-ink-soft">Only what you set here changes below the mobile breakpoint. Leave a field empty to use the desktop value.</p>}
      {block.type === 'footer' && <FooterInfo />}
      {block.type === 'divider' && !mobile && <p className="text-[13px] text-ink-soft">A thin horizontal line.</p>}
      {block.type === 'image' && !mobile && (
        <>
          <AssetPicker value={block.props.assetId as string | undefined} onPick={(a) => onChange({ ...block, props: { ...block.props, assetId: a.id, ...(block.props.alt ? {} : { alt: a.alt }) } })} />
          {errors._ && <p role="alert" className="text-[13px] text-signal">{errors._}</p>}
        </>
      )}
      {block.type === 'columns' && !mobile && (
        <div>
          <label className="label" htmlFor="cols-n">Columns</label>
          <select id="cols-n" className="field" value={count} onChange={(e) => setCount(Number(e.target.value))}><option value={2}>2 columns</option><option value={3}>3 columns</option></select>
        </div>
      )}
      {block.type === 'html' && !mobile && (
        <p role="note" className="rounded-md border border-signal/30 bg-signal-wash p-2 text-[13px]">
          Raw HTML is flagged in the pre-send checks. It is sanitised, and email apps render it unpredictably. Prefer the other blocks.
        </p>
      )}
      {block.type === 'social' && !mobile && (
        <div>
          <span className="label">Links</span>
          <SocialLinks links={links} onSet={(l) => set('links', l)} />
          {Object.entries(errors).filter(([k]) => k.startsWith('links')).map(([k, m]) => <p key={k} role="alert" className="mt-1 text-[13px] text-signal">{m}</p>)}
        </div>
      )}
      {defs.filter((d) => !(mobile && block.type === 'html')).map((d) => (
        <Field key={d.key} id={`insp-${d.key}`} def={d} value={bag[d.key]} onSet={(v) => set(d.key, v)} error={mobile ? undefined : errors[d.key]} />
      ))}
      {!mobile && <AudienceSection block={block} onChange={onChange} />}
    </div>
  );
}
