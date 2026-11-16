'use client';

import { useEffect, useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';
import { getBrandKitAction, saveBrandKitAction } from '@/app/(app)/marketing/templates/actions';
import { AssetPicker } from './index';

const COLORS = ['primary', 'text', 'background', 'accent'] as const;
const FONTS = ['heading', 'body'] as const;

/** Brand kit editor, opened from the editor. Saving needs marketing.configure; the postal address is required. */
export function BrandKitPanel({ onClose }: { onClose?: () => void }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [d, setD] = useState({
    logoAssetId: '', companyName: '', postalAddress: '', footerText: '', buttonBg: '', buttonColor: '', buttonRadius: '',
    colors: {} as Record<string, string>, fonts: {} as Record<string, string>,
  });
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getBrandKitAction().then((r) => {
      if (!r.ok) return;
      const k = r.data as Record<string, any>;
      setD({
        logoAssetId: k.LogoAssetId ?? '', companyName: k.CompanyName ?? '', postalAddress: k.PostalAddress ?? '', footerText: k.FooterText ?? '',
        buttonBg: k.ButtonStyle?.background ?? '', buttonColor: k.ButtonStyle?.color ?? '', buttonRadius: String(k.ButtonStyle?.radius ?? ''),
        colors: k.Colors ?? {}, fonts: k.Fonts ?? {},
      });
    });
  }, []);
  const save = () => {
    if (!d.postalAddress.trim()) { setError('The postal address is required. Every marketing email must include one.'); return; }
    setError(null);
    start(async () => {
      const r = await act(saveBrandKitAction({
        logoAssetId: d.logoAssetId || null, colors: d.colors, fonts: d.fonts, companyName: d.companyName, postalAddress: d.postalAddress, footerText: d.footerText,
        buttonStyle: Object.fromEntries(Object.entries({ background: d.buttonBg, color: d.buttonColor, radius: d.buttonRadius }).filter(([, v]) => v)),
      }), 'Brand kit saved');
      if (r) onClose?.();
    });
  };
  return (
    <form className="space-y-4 p-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <h2 className="font-display text-[18px] font-extrabold">Brand kit</h2>
      <AssetPicker value={d.logoAssetId} onPick={(a) => setD({ ...d, logoAssetId: a.id })} />
      <p className="-mt-2 text-[13px] text-ink-soft">Pick the logo from the uploaded images.</p>
      <div>
        <label className="label" htmlFor="bk-company">Company name</label>
        <input id="bk-company" className="field" required value={d.companyName} onChange={(e) => setD({ ...d, companyName: e.target.value })} />
      </div>
      <div className="grid grid-cols-2 gap-2">
        {COLORS.map((c) => (
          <div key={c}>
            <label className="label capitalize" htmlFor={`bk-c-${c}`}>{c} colour</label>
            <input id={`bk-c-${c}`} className="field" placeholder="#rrggbb" value={d.colors[c] ?? ''} onChange={(e) => setD({ ...d, colors: { ...d.colors, [c]: e.target.value } })} />
          </div>
        ))}
        {FONTS.map((f) => (
          <div key={f}>
            <label className="label capitalize" htmlFor={`bk-f-${f}`}>{f} font</label>
            <input id={`bk-f-${f}`} className="field" placeholder="Arial, sans-serif" value={d.fonts[f] ?? ''} onChange={(e) => setD({ ...d, fonts: { ...d.fonts, [f]: e.target.value } })} />
          </div>
        ))}
      </div>
      <fieldset className="grid grid-cols-3 gap-2">
        <legend className="label">Button style</legend>
        <input className="field" aria-label="Button background" placeholder="Background" value={d.buttonBg} onChange={(e) => setD({ ...d, buttonBg: e.target.value })} />
        <input className="field" aria-label="Button text colour" placeholder="Text" value={d.buttonColor} onChange={(e) => setD({ ...d, buttonColor: e.target.value })} />
        <input className="field" aria-label="Button corner radius" placeholder="Radius px" value={d.buttonRadius} onChange={(e) => setD({ ...d, buttonRadius: e.target.value })} />
      </fieldset>
      <div>
        <label className="label" htmlFor="bk-addr">Postal address</label>
        <textarea id="bk-addr" className="field min-h-20" required aria-describedby="bk-addr-note" value={d.postalAddress} onChange={(e) => setD({ ...d, postalAddress: e.target.value })} />
        <p id="bk-addr-note" className="mt-1 text-[13px] text-ink-soft">Required. Every marketing email must include a postal address.</p>
      </div>
      <div>
        <label className="label" htmlFor="bk-foot">Footer text</label>
        <textarea id="bk-foot" className="field min-h-16" value={d.footerText} onChange={(e) => setD({ ...d, footerText: e.target.value })} />
      </div>
      {error && <p role="alert" className="text-[13px] text-signal">{error}</p>}
      <div className="flex justify-end gap-2">
        {onClose && <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>}
        <Button type="submit" variant="primary" disabled={pending}>Save brand kit</Button>
      </div>
    </form>
  );
}
