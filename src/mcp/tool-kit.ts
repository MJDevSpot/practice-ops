import { z } from 'zod';
import type { Ctx } from '../platform/context';

/** Shared building blocks for MCP tool definitions (core tools in tools.ts, platform tools in platform-tools.ts). */

/** read: no change · write: changes Practice Ops · human: a decision a person must confirm (prepare, then commit) */
export type Kind = 'read' | 'write' | 'human';

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  kind: Kind;
  destructive?: boolean;
  input: S;
  run(ctx: Ctx, args: z.infer<z.ZodObject<S>>): Promise<unknown>;
  /** Human tools: a deterministic statement of what will happen, shown to the person before they confirm. */
  prepare?(ctx: Ctx, args: z.infer<z.ZodObject<S>>): Promise<unknown>;
  /**
   * Write tools only (Phase 2): when this returns true for a call, the call is treated exactly as a human tool:
   * it needs `prepare`, and nothing runs until the person confirms with the token. Must be deterministic for the args.
   */
  humanWhen?(ctx: Ctx, args: z.infer<z.ZodObject<S>>): Promise<boolean>;
}

export const tool = <S extends z.ZodRawShape>(t: ToolDef<S>) => t as unknown as ToolDef;

export const ref = (what: string) => z.string().min(1).describe(`${what}: an Id or a name. Two matches return the candidates instead of guessing.`);
export const date = (what: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe(`${what} as YYYY-MM-DD`);
export const cents = (what: string) => z.number().int().describe(`${what} in integer cents (USD). $100.00 is 10000.`);
export const hundredths = (what: string) => z.number().int().describe(`${what} in hundredths. 1.5 is 150; 3 is 300.`);
export const values = z.record(z.string(), z.unknown()).describe('Field values by API name. Call describe_object first for names, types and units.');
export const filter = z.object({
  field: z.string(), op: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'isNull', 'notNull']).optional(), value: z.unknown().optional(),
});
