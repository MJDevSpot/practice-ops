'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { crm, OpsError, records, type Ctx } from '@/services';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Same shape as platform-actions: the signed-in user's context, errors returned as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/settings');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error(e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

// ── Pipelines and stages (crm.configure, enforced by the services) ─────────────────────────────
export interface StageValues { name: string; probability: number; group: 'Open' | 'Won' | 'Lost'; forecastCategory: string; requiredFields?: string[] }

export const createPipelineAction = async (input: { name: string; isDefault?: boolean; stages: StageValues[] }) =>
  run((c) => crm.deals.createPipeline(c, input as Parameters<typeof crm.deals.createPipeline>[1]));

export const updatePipelineAction = async (id: string, values: { name?: string; isActive?: boolean; isDefault?: boolean; description?: string | null }) =>
  run((c) => records.update(c, 'Pipeline', id, {
    ...(values.name !== undefined && { Name: values.name }), ...(values.isActive !== undefined && { IsActive: values.isActive }),
    ...(values.isDefault !== undefined && { IsDefault: values.isDefault }), ...(values.description !== undefined && { Description: values.description }),
  }));

export const deletePipelineAction = async (id: string) => run((c) => records.remove(c, 'Pipeline', id));

export const createStageAction = async (input: StageValues & { pipeline: string }) =>
  run(async (c) => {
    const siblings = await records.query(c, 'PipelineStage', { where: [{ field: 'PipelineId', value: input.pipeline }], fields: ['SortOrder'], limit: 500 });
    const next = siblings.records.reduce((m, s) => Math.max(m, Number(s.SortOrder) + 1), 0);
    return records.create(c, 'PipelineStage', {
      Name: input.name, PipelineId: input.pipeline, SortOrder: next, Probability: input.probability, StageGroup: input.group,
      ForecastCategory: input.forecastCategory, RequiredFields: input.requiredFields ?? [],
    });
  });

export const updateStageAction = async (id: string, values: Partial<StageValues> & { sortOrder?: number; isActive?: boolean }) =>
  run((c) => records.update(c, 'PipelineStage', id, {
    ...(values.name !== undefined && { Name: values.name }), ...(values.probability !== undefined && { Probability: values.probability }),
    ...(values.group !== undefined && { StageGroup: values.group }), ...(values.forecastCategory !== undefined && { ForecastCategory: values.forecastCategory }),
    ...(values.requiredFields !== undefined && { RequiredFields: values.requiredFields }), ...(values.sortOrder !== undefined && { SortOrder: values.sortOrder }),
    ...(values.isActive !== undefined && { IsActive: values.isActive }),
  }));

/** A stage that still has deals fails with the hook's CONFLICT message, which the screen shows as is. */
export const deleteStageAction = async (id: string) => run((c) => records.remove(c, 'PipelineStage', id));

// ── Service catalog ─────────────────────────────────────────────────────────────────────────────
/** The unit must be on the active ContractLineItem Unit picklist; the match is case-insensitive and stored as the list spells it. */
async function validUnit(c: Ctx, unit: string): Promise<string> {
  const list = await records.query(c, 'PicklistValue', { where: [{ field: 'ObjectName', value: 'ContractLineItem' }, { field: 'FieldName', value: 'Unit' }, { field: 'IsActive', value: true }], orderBy: [{ field: 'SortOrder' }], limit: 200 });
  const names = list.records.map((r) => String(r.Name));
  const hit = names.find((n) => n.toLowerCase() === unit.trim().toLowerCase());
  if (!hit) throw new OpsError('VALIDATION', `"${unit}" is not a valid unit.`, `Use one of: ${names.join(', ')}.`, { allowed: names });
  return hit;
}

export interface ProductValues { id?: string; name?: string; code?: string | null; unit?: string; defaultUnitPrice?: number | null; revenueSchedule?: string; isActive?: boolean; description?: string | null }

/** Creates a product, or updates it when `id` is given. */
export const saveProductAction = async (input: ProductValues) =>
  run(async (c) => {
    const v: Record<string, unknown> = {};
    if (input.name !== undefined) v.Name = input.name;
    if (input.code !== undefined) v.Code = input.code || null;
    if (input.unit !== undefined) v.Unit = await validUnit(c, input.unit);
    if (input.defaultUnitPrice !== undefined) v.DefaultUnitPrice = input.defaultUnitPrice;
    if (input.revenueSchedule !== undefined) v.RevenueSchedule = input.revenueSchedule;
    if (input.isActive !== undefined) v.IsActive = input.isActive;
    if (input.description !== undefined) v.Description = input.description || null;
    return input.id ? records.update(c, 'Product', input.id, v) : records.create(c, 'Product', v);
  });

export const deleteProductAction = async (id: string) => run((c) => records.remove(c, 'Product', id));

// ── Mailbox ─────────────────────────────────────────────────────────────────────────────────────

export const mailboxStatusAction = async () => run(async () => ({ configured: crm.mailbox.mailboxConfigured(), envVars: crm.mailbox.missingMailboxSettings() }));

export const disconnectMailboxAction = async (id: string) => run((c) => crm.mailbox.disconnect(c, id));

export const updateMailboxSettingsAction = async (input: { connection: string; syncMail?: boolean; syncCalendar?: boolean; storeBodies?: boolean; excludedDomains?: string[] }) =>
  run((c) => crm.mailbox.updateMailboxSettings(c, input));

// ── CSV import (Contact, Account and Deal) ──────────────────────────────────────────────────────
export type ImportObject = 'Contact' | 'Account' | 'Deal';

/** Header and a small preview, so the screen can offer the column mapping. */
export const parseCsvAction = async (text: string) =>
  run(async () => {
    const table = crm.data.parseCsv(text);
    const header = (table[0] ?? []).map((h) => h.trim());
    const body = table.slice(1).filter((r) => r.some((c) => c.trim() !== ''));
    return { header, rows: body.length, preview: body.slice(0, 3) };
  });

/** The fields a column can be mapped to: writable fields and the active custom fields. */
export const importFieldsAction = async (object: ImportObject) =>
  run(async (c) => {
    const d = await records.describeObject(c, object);
    const fields = d.fields.filter((f) => !f.readOnly && f.name !== 'Custom').map((f) => ({ name: f.name, label: f.label ?? f.name, required: f.required }));
    const custom = (d.customFields as { apiName: string; label: string }[]).map((f) => ({ name: `Custom.${f.apiName}`, label: f.label, required: false }));
    return { fields: [...fields, ...custom] };
  });

/** Dry run first, then the real run with the same input. The page segment sets maxDuration = 300 for the real run. */
export const importCsvAction = async (input: { object: ImportObject; csv: string; mapping: Record<string, string>; onDuplicate: 'skip' | 'update' | 'create'; dryRun: boolean }) =>
  run((c) => crm.data.importCsv(c, input));
