import { handleRest } from '@/api/rest';
import { database } from '@/services';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ object: string; id: string }> };

async function run(req: Request, { params }: Ctx): Promise<Response> {
  const { object, id } = await params;
  return handleRest(req, { object, id }, { db: (await database()).db });
}

/** REST record: get (GET), update (PATCH). DELETE is answered 405 by handleRest. */
export const GET = run;
export const POST = run;
export const PUT = run;
export const PATCH = run;
export const DELETE = run;
