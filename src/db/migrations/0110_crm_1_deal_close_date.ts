/** Deal.CloseDate becomes optional: real early-stage deals have none. Won stages still require it (Deal hook). Frozen. */
export const sql0110Crm1DealCloseDate = `
alter table "deal" alter column "close_date" drop not null;
`;
