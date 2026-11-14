import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { OBJECTS } from '@/platform/objects';
import { has } from '@/services';
import { boardFor } from './board';
import { NewDealButton } from '@/components/crm/new-record';
import { PipelineBoard, type FieldMeta } from './pipeline-board';

export const metadata = { title: 'Pipeline' };

export default async function PipelinePage({ searchParams }: { searchParams: Promise<{ pipeline?: string }> }) {
  const { pipeline } = await searchParams;
  const ctx = await screenCtx();
  if (!has(ctx, 'crm.view')) notFound();
  const board = await boardFor(ctx, pipeline);
  if (!board.pipeline) {
    return (
      <>
        <PageHeader title="Pipeline" />
        <Card><EmptyState title="No pipeline yet">A user who configures the CRM can add a pipeline in Settings.</EmptyState></Card>
      </>
    );
  }
  const fields: Record<string, FieldMeta> = {};
  for (const [name, fd] of Object.entries(OBJECTS.Deal!.fields)) fields[name] = { label: fd.label ?? name.replace(/([a-z])([A-Z])/g, '$1 $2'), kind: fd.kind, values: fd.values ? [...fd.values] : undefined };
  return (
    <>
      <div className="mb-3 flex justify-end"><NewDealButton ctx={ctx} pipelineId={board.pipeline.Id} /></div>
      <PipelineBoard board={board} fields={fields} />
    </>
  );
}
