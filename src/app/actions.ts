'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { DEV_AUTH, screenCtx } from '@/auth/session';
import { access, bank, basecamp, board, clientView, close, portalAccess, contracts, core, invoices, OpsError, records, time, type Ctx } from '@/services';

export type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Every screen write goes through here: same service layer as the MCP, errors returned as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error(e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export const logTimeAction = async (input: time.LogTimeInput) => run((c) => time.logTime(c, input));
export const updateTimeAction = async (id: string, patch: { DurationMinutes?: number; Description?: string | null; IsBillable?: boolean }) => run((c) => records.update(c, 'TimeEntry', id, patch));
export const deleteTimeAction = async (id: string) => run((c) => records.remove(c, 'TimeEntry', id));
export const restoreAction = async (object: string, id: string) => run((c) => records.undelete(c, object, id));
export const startTimerAction = async (input: { project: string; task?: string; category?: string; description?: string }) => run((c) => time.startTimer(c, input));
export const stopTimerAction = async (input: { discard?: boolean } = {}) => run((c) => time.stopTimer(c, input));
export const setWeekCellAction = async (input: Parameters<typeof time.setWeekCell>[1]) => run((c) => time.setWeekCell(c, input));
export const approveTimeAction = async (ids: string[]) => run((c) => time.approveTime(c, ids));

export const createRecordAction = async (object: string, values: Record<string, unknown>) => run((c) => records.create(c, object, values));
export const updateRecordAction = async (object: string, id: string, values: Record<string, unknown>) => run((c) => records.update(c, object, id, values));
export const createContractAction = async (input: Parameters<typeof contracts.createContract>[1]) => run((c) => contracts.createContract(c, input));
export const addLineAction = async (input: Parameters<typeof contracts.addContractLine>[1]) => run((c) => contracts.addContractLine(c, input));
export const recordDeliveryAction = async (input: Parameters<typeof contracts.recordDelivery>[1]) => run((c) => contracts.recordDelivery(c, input));

export const setCostRateAction = async (input: Parameters<typeof time.setCostRate>[1]) => run((c) => time.setCostRate(c, input));
export const setSettingAction = async (key: string, value: boolean | number | string) => run((c) => core.setSetting(c, key as keyof core.Settings, value as never));
export const togglePermissionAction = async (user: string, permission: string, on: boolean) =>
  run((c) => (on ? access.grantPermission(c, { user, permission }) : access.revokePermission(c, { user, permission })));

export const toggleGroupAction = async (user: string, group: string, on: boolean) => run((c) => access.setUserGroup(c, { user, group, on }));

export const answerCloseItemAction = async (input: { id: string; answer: string; note?: string }) => run((c) => close.answerCloseItem(c, input));
export const waiveCloseItemAction = async (input: { id: string; reason: string }) => run((c) => close.waiveCloseItem(c, input));
export const runCloseChecksAction = async (period: string) => run((c) => close.runCloseChecks(c, period));
export const closePeriodAction = async (period: string) => run((c) => close.closePeriod(c, period));
export const reopenPeriodAction = async (input: { period: string; reason: string }) => run((c) => close.reopenPeriod(c, input));
export const shareTaskAction = async (input: { task: string; clientTitle?: string; clientDescription?: string }) => run((c) => clientView.shareTask(c, input));
export const unshareTaskAction = async (task: string) => run((c) => clientView.unshareTask(c, task));
export const grantPortalAccessAction = async (input: { contact: string; project: string }) => run((c) => portalAccess.grantPortalAccess(c, input));
export const revokePortalAccessAction = async (input: { contact: string; project: string }) => run((c) => portalAccess.revokePortalAccess(c, input));
export const syncBankAction = async () => run((c) => bank.syncBank(c));
export const matchTransactionAction = async (input: bank.MatchInput) => run((c) => bank.matchTransaction(c, input));
export const unmatchTransactionAction = async (id: string) => run((c) => bank.unmatchTransaction(c, id));
// Mercury invoices: mapping a customer and linking an invoice are a person's decisions, confirmed on screen.
export const mapMercuryCustomerAction = async (input: { customer: string; account: string }) => run((c) => invoices.mapMercuryCustomer(c, input));
export const linkInvoiceAction = async (input: { invoice: string; contract: string }) => run((c) => invoices.linkInvoiceToContract(c, input));
// Basecamp: Practice Ops only reads Basecamp. Disconnecting is a human decision, confirmed on screen.
export const disconnectBasecampAction = async () => run((c) => basecamp.disconnectBasecamp(c));
export const listBasecampProjectsAction = async () => run((c) => basecamp.listBasecampProjects(c));
export const linkBasecampProjectAction = async (input: { project: string; basecampProject: string; syncMode?: string }) => run((c) => basecamp.linkProject(c, input));
export const unlinkBasecampProjectAction = async (project: string) => run((c) => basecamp.unlinkProject(c, project));
export const syncBasecampProjectAction = async (link: string) => run((c) => basecamp.syncProject(c, link, { trigger: 'Manual' }));

export const cardDetailAction = async (card: string) => run((c) => board.cardDetail(c, card));
export const createCardAction = async (input: Parameters<typeof board.createCard>[1]) => run((c) => board.createCard(c, input));
export const updateCardAction = async (input: Parameters<typeof board.updateCard>[1]) => run((c) => board.updateCard(c, input));
export const moveCardAction = async (input: Parameters<typeof board.moveCard>[1]) => run((c) => board.moveCard(c, input));
export const archiveCardAction = async (input: Parameters<typeof board.archiveCard>[1]) => run((c) => board.archiveCard(c, input));
export const addCardCommentAction = async (input: Parameters<typeof board.addCardComment>[1]) => run((c) => board.addCardComment(c, input));
export const linkCardAction = async (input: Parameters<typeof board.linkCard>[1]) => run((c) => board.linkCard(c, input));
export const unlinkCardAction = async (input: Parameters<typeof board.unlinkCard>[1]) => run((c) => board.unlinkCard(c, input));
export const addColumnAction = async (input: Parameters<typeof board.addColumn>[1]) => run((c) => board.addColumn(c, input));
export const updateColumnAction = async (input: Parameters<typeof board.updateColumn>[1]) => run((c) => board.updateColumn(c, input));
export const reorderColumnsAction = async (input: Parameters<typeof board.reorderColumns>[1]) => run((c) => board.reorderColumns(c, input));

/** Development only: view the app as another seeded user to check what a limited user sees. */
export async function viewAsAction(email: string | null) {
  if (!DEV_AUTH) return;
  const jar = await cookies();
  if (email) jar.set('ops_dev_user', email, { httpOnly: true, sameSite: 'lax', path: '/' });
  else jar.delete('ops_dev_user');
  revalidatePath('/', 'layout');
}

export interface PaletteData {
  projects: { Id: string; Name: string }[];
  categories: { Id: string; Name: string }[];
  accounts: { Id: string; Name: string }[];
  contracts: { Id: string; Name: string }[];
}
