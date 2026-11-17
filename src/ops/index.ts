/** The Phase 6 service namespace (`services.ops`). Importing it registers the retention, privacy and alert jobs. */
export * as retention from './retention';
export * as privacy from './privacy';
export * as personData from './person-data';
export * as alerts from './alerts';
export * as setup from './setup';
export { ensureP6Setup } from './setup';
