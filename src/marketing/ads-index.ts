/** The ads service namespace (`services.ads`), Phase 5. Importing it registers every ads hook and job. */
export * as accounts from './ads';
export * as spend from './ads-import';
export * as clicks from './clicks';
export * as conversions from './ads-conversions';
export * as leadGen from './ads-leadgen';
export * as touchpoints from './attribution-touch';
export * as attribution from './attribution';
export { adAdapter, setAdAdapter } from './ads-types';
export { ensureP5Setup, attributionSettingsRow } from './setup';
