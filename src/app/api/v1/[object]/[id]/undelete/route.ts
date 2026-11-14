import { handleRest } from '@/api/rest';
import { database } from '@/services';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ object: string; id: string }> };

async function run(req: Request, { params }: Ctx): Promise<Response> {
  const { object, id } = await params;
  return handleRest(req, { object, id, action: 'undelete' }, { db: (await database()).db });
}

/** Restores a record deleted within the last 30 days. */
export const POST = run;
export const GET = run;
export const PUT = run;
export const PATCH = run;
export const DELETE = run;
