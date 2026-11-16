'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { has, marketing, OpsError, records, type Ctx } from '@/services';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Same shape as the other screen actions: the signed-in user's context, errors returned as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/templates');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-templates]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

const bad = (m: string, h?: string) => new OpsError('VALIDATION', m, h);

export interface BrandKitInput {
  logoAssetId?: string | null; colors?: Record<string, string>; fonts?: Record<string, string>; buttonStyle?: Record<string, string>;
  companyName: string; postalAddress: string; footerText?: string;
}

/** Reads the brand kit (marketing.view). */
export async function getBrandKitAction() {
  return run((c) => marketing.brandKitRow(c));
}

/** Saves the brand kit. Needs marketing.configure; the postal address is required because every marketing email carries it. */
export async function saveBrandKitAction(input: BrandKitInput) {
  return run(async (c) => {
    if (!has(c, 'marketing.configure')) {
      throw new OpsError('PERMISSION_DENIED', 'You do not have permission to change the brand kit.', 'Ask a user who manages permissions to grant "marketing.configure".');
    }
    if (!input.companyName?.trim()) throw bad('The company name is required.', 'Enter the name that appears in the email footer.');
    if (!input.postalAddress?.trim()) throw bad('The postal address is required.', 'Every marketing email must include a postal address. Enter it and save again.');
    const kit = await marketing.brandKitRow(c);
    return records.update(c, 'BrandKit', kit.Id, {
      LogoAssetId: input.logoAssetId || null, Colors: input.colors ?? {}, Fonts: input.fonts ?? {}, ButtonStyle: input.buttonStyle ?? {},
      CompanyName: input.companyName.trim(), PostalAddress: input.postalAddress.trim(), FooterText: input.footerText?.trim() || null,
    });
  });
}

/** Uploads one image from a form with a `file` field (and optional `alt`). Size and type rules are the asset service's. */
export async function uploadAssetAction(form: FormData) {
  return run(async (c) => {
    const f = form.get('file');
    if (!(f instanceof File)) throw bad('Choose an image to upload.');
    const a = await marketing.assets.uploadAsset(c, { fileName: f.name, contentType: f.type, bytes: new Uint8Array(await f.arrayBuffer()), altText: String(form.get('alt') ?? '') || undefined });
    return { id: a.Id, name: a.Name, width: a.Width, height: a.Height, url: await marketing.assets.assetUrl(c, a.Id) };
  });
}

/** Lists recent uploaded images with their public URLs, for the asset picker. */
export async function listAssetsAction() {
  return run(async (c) => {
    const r = await records.query(c, 'MarketingAsset', { limit: 60, orderBy: [{ field: 'CreatedAt', dir: 'desc' }] } as never);
    return Promise.all(r.records.map(async (a) => ({ id: a.Id as string, name: a.Name as string, alt: (a.AltText as string | null) ?? '', url: await marketing.assets.assetUrl(c, a.Id as string) })));
  });
}

/** Checks one block's props against the block schema; returns plain-sentence errors for the inspector to show inline. */
export async function validateBlockAction(type: string, props: Record<string, unknown>) {
  return run(async () => {
    const r = marketing.render.blockDocumentSchema.safeParse({ version: 1, root: ['b'], blocks: { b: { type, props } } });
    return { errors: r.success ? [] : r.error.issues.map((i) => ({ path: i.path.slice(4).join('.'), message: i.message })) };
  });
}

/** Creates an email from a template and returns its id; the caller opens /marketing/emails/<id>. */
export async function useTemplateAction(templateId: string, name?: string) {
  return run(async (c) => {
    const t = await records.get(c, 'Email', templateId);
    const e = await marketing.content.createEmail(c, { name: name?.trim() || `${t.Name} (copy)`, kind: t.Kind, fromTemplateId: templateId });
    return { id: e.Id as string };
  });
}

/** Copies an email into a new template. */
export async function saveAsTemplateAction(emailId: string, name: string) {
  return run((c) => marketing.content.saveAsTemplate(c, emailId, name));
}

/** Saves reusable blocks, `{ root, blocks }`. */
export async function saveSectionAction(input: { name: string; blocks: unknown; category?: string }) {
  return run((c) => marketing.content.saveSection(c, input));
}

/** Deletes a saved section (it can be restored from the audit trail). */
export async function deleteSectionAction(id: string) {
  return run((c) => records.remove(c, 'SavedSection', id));
}
