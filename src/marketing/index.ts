/** The marketing service namespace (`services.marketing`). Importing this module registers every marketing hook and job. */
export * as domains from './domains';
export * as consent from './consent';
export * as gate from './gate';
export * as segments from './segments';
export * as lists from './lists';
export * as render from './render';
export * as tokens from './tokens';
export * as tokenCatalog from './tokens-catalog';
export * as merge from './merge';
export * as events from './events';
export * as content from './content';
export * as assets from './assets';
export * as checks from './checks';
export * as preview from './preview';
export * as broadcasts from './broadcast';
export * as dispatch from './dispatch';
export * as sequences from './sequences';
export * as campaigns from './campaigns';
export * as memberships from './memberships';
export * as reports from './reports';
export * as ai from './ai';
export { ensureMarketingSetup, settingsRow, brandKitRow } from './setup';
// Phase 3: forms, website data, lead scoring, booking.
export * as forms from './forms';
export * as submit from './submit';
export * as doi from './doi';
export * as tracking from './tracking';
export * as identity from './identity';
export * as webEvents from './web-events';
export * as links from './links';
export * as scoring from './scoring';
export * as booking from './booking';
export * as bookingIntake from './booking-intake';
export { ensureP3Setup, trackingSettingsRow } from './setup';
// Phase 4: text messages.
export * as smsPhone from './sms-phone';
export * as smsSegments from './sms-segments';
export * as smsConsent from './sms-consent';
export * as smsContent from './sms-content';
export * as smsSend from './sms-send';
export * as smsInbound from './sms-inbound';
export * as rollups from './rollups';
export { ensureP4Setup, textSettingsRow } from './sms-setup';
import { registerTextNumberListener } from './sms-phone';
registerTextNumberListener();

// Every saved version runs the 2.11 pre-send checks (PM wiring). Tests never reach the network: links count as live there.
import { setVersionChecker } from './content';
import { versionChecker } from './checks';
const okFetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
setVersionChecker((ctx, id) => versionChecker(ctx, id, { fetch: process.env.VITEST ? okFetch : globalThis.fetch }));
