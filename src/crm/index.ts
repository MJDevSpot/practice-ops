/** The CRM service namespace (`services.crm`). Importing this module registers every CRM hook and job handler. */
import './hooks';
import '../integrations/mailbox';

export * as deals from './deals';
export * as forecast from './forecast';
export * as activity from './activity';
export * as timeline from './timeline';
export * as data from './data';
export * as quotes from './quotes';
export * as views from './views';
export * as convert from './convert';
export * as twenty from './import-twenty';
export * as scope from './scope';
export * as relations from './relations';
export * as mailbox from '../integrations/mailbox';
export { ensureCrmSetup } from './grants';
