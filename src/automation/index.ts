/** The automation service namespace (`services.automation`). Importing this module registers every step, job and listener. */
export * as engine from './engine';
export * as signals from './signals';
export * as versions from './versions';
export * as steps from './steps';
export * as sendStep from './send-step';
export * as assetActions from './asset-actions';
export * as setup from './setup';
export { ensureAutomationSetup } from './setup';
