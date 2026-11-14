/** Ledger lane: appendOnly ledger tables refuse UPDATE and DELETE (forbid_change comes from 0002). */
export const sql0101PlatformLedger = `
create trigger "webhook_delivery_append_only" before update or delete on "webhook_delivery"
  for each row execute function forbid_change();
`;
