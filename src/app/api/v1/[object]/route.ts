import { handleRest } from '@/api/rest';
import { database } from '@/services';

export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ object: string }> };

async function run(req: Request, { params }: Ctx): Promise<Response> {
  const { object } = await params;
  return handleRest(req, { object }, { db: (await database()).db });
}

/** REST collection: query (GET), create (POST), upsert (PUT). Everything else is refused by handleRest. */
export const GET = run;
export const POST = run;
export const PUT = run;
export const PATCH = run;
export const DELETE = run;
