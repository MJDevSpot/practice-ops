import { marketing, OpsError, type Ctx } from '../../../../services';

/** What the campaign screens do, with the caller's context passed in (tests call these directly). */
type Row = Record<string, unknown>;

/** "1,234.56" or "$1234.56" to whole cents. Anything else, or a negative amount, is refused. */
export function dollarsToCents(text: string): number {
  const t = String(text ?? '').trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) throw new OpsError('VALIDATION', `"${text}" is not an amount in dollars.`, 'Type a number such as 1500 or 1234.56.');
  const [d, c = ''] = t.split('.');
  return Number(d) * 100 + Number(c.padEnd(2, '0'));
}

export interface CampaignInput { name: string; goal?: string; budgetDollars?: string; startDate?: string; endDate?: string }

/** Creates a campaign. The budget is typed in dollars and stored in cents. */
export async function createCampaignDollars(ctx: Ctx, input: CampaignInput): Promise<Row> {
  const blank = (s?: string) => !s || !s.trim();
  if (input.startDate && input.endDate && input.endDate < input.startDate) throw new OpsError('VALIDATION', 'The end date is before the start date.', 'Pick an end date on or after the start.');
  return marketing.campaigns.createCampaign(ctx, {
    name: input.name,
    ...(blank(input.goal) ? {} : { goal: input.goal!.trim() }),
    ...(blank(input.budgetDollars) ? {} : { budget: dollarsToCents(input.budgetDollars!) }),
    ...(blank(input.startDate) ? {} : { startDate: input.startDate }),
    ...(blank(input.endDate) ? {} : { endDate: input.endDate }),
  });
}

/** What is planned in the month (YYYY-MM): broadcasts by day and active sequences. */
export async function monthCalendarFor(ctx: Ctx, month: string): Promise<Row[]> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new OpsError('VALIDATION', 'That month is not valid.', 'Use a month like 2026-11.');
  const [y, m] = month.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return marketing.campaigns.campaignCalendar(ctx, { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` });
}
