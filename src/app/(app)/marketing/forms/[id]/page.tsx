import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { AssetActionsPanel } from '@/components/marketing/forms/asset-actions-panel';
import { EmbedPanel } from '@/components/marketing/forms/embed-panel';
import { FieldBuilder } from '@/components/marketing/forms/field-builder';
import { SettingsPanel } from '@/components/marketing/forms/settings-panel';
import { SubmissionsTable } from '@/components/marketing/forms/submissions-table';
import { PageHeader } from '@/components/ui';
import type { FormField } from '@/marketing/p3-types';
import { has, OpsError } from '@/services';
import {
  addAssetActionAction, archiveFormAction, publishFormAction, saveFieldsAction, saveSettingsAction, startJourneyAction, submissionsAction,
} from '../actions';
import { assetActionsFor, builderOptions, embedFor, formFor, journeysForFormFor, submissionsFor } from '../ops';

export const metadata = { title: 'Form' };

export default async function FormPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  let form;
  try { form = await formFor(ctx, id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  const canEdit = has(ctx, 'marketing.edit');
  const [options, embed, subs, journeys, actions] = await Promise.all([
    builderOptions(ctx), embedFor(ctx, id), submissionsFor(ctx, id, {}),
    has(ctx, 'automation.view') ? journeysForFormFor(ctx, id).catch(() => []) : Promise.resolve([]),
    has(ctx, 'automation.view') ? assetActionsFor(ctx, id) : Promise.resolve([]),
  ]);
  const fields = (form.Fields as FormField[]) ?? [];
  const editable = canEdit && form.Status !== 'Archived';
  return (
    <>
      <PageHeader
        eyebrow={<Link href="/marketing/forms" className="hover:underline">Forms</Link>}
        title={String(form.Name)}
        lead={`${String(form.Status)}. ${String(form.Submissions ?? 0)} submissions.`}
      />
      <FieldBuilder
        initial={fields} contactFields={options.contactFields} accountFields={options.accountFields.map((a) => ({ ...a, label: `Account: ${a.label}` }))}
        canEdit={editable} save={saveFieldsAction.bind(null, id)}
      />
      <SettingsPanel
        form={form} hasConsentField={fields.some((f) => f.type === 'consent')} canEdit={canEdit} options={options}
        journeys={journeys.map((j) => ({ id: String(j.Id), name: String(j.Name), status: String(j.Status) }))} canStartJourney={has(ctx, 'automation.edit') && canEdit}
        startJourney={startJourneyAction.bind(null, id)} save={saveSettingsAction.bind(null, id)} publish={publishFormAction.bind(null, id)} archive={archiveFormAction.bind(null, id)}
      />
      <EmbedPanel script={embed.script} iframe={embed.iframe} hostedUrl={embed.hostedUrl} live={form.Status === 'Live'} baseMissing={embed.baseMissing} />
      <SubmissionsTable initial={subs} load={submissionsAction.bind(null, id)} />
      {has(ctx, 'automation.view') && (
        <AssetActionsPanel
          actions={actions.map((a) => ({ Id: String(a.Id), Name: String(a.Name), Status: String(a.Status) }))}
          lists={options.lists} sequences={options.sequences} emails={options.operationalEmails}
          canEdit={has(ctx, 'automation.edit')} add={addAssetActionAction.bind(null, id)}
        />
      )}
    </>
  );
}
