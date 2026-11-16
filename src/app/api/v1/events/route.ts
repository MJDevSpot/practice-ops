import { handleEvents } from '@/marketing/web-events';

export const dynamic = 'force-dynamic';

/** Custom events API (Ruling 4): POST {"events": [...]} with "Authorization: Bearer <key>". Other methods are refused. */
export async function POST(req: Request): Promise<Response> {
  return handleEvents(req);
}
