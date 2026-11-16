/** Types shared across the Phase 3 marketing packages (PM-owned, contract `docs/build/contract/phase-3.md`). Changing one needs the PM. */
import type { WEB_EVENT_TYPES } from './p3-objects';

/** The kinds of field a form may hold. `consent` is a checkbox whose wording is stored exactly as shown. */
export type FieldType = 'text' | 'email' | 'phone' | 'textarea' | 'select' | 'checkbox' | 'hidden' | 'consent'
  /** Phase 4: unticked box with the text consent wording; needs a `phone` field on the form. */
  | 'text_consent';

/** `maps` is a Contact or Account field name, or blank (kept only on the submission). Hidden fields fill from UTM or the page. */
export interface FormField {
  id: string; type: FieldType; label: string; maps?: string; required?: boolean; options?: string[];
  maxLength?: number; hiddenSource?: 'utm_source' | 'utm_medium' | 'utm_campaign' | 'utm_term' | 'utm_content' | 'page_url' | 'referrer';
  progressive?: { replaces: string };
}

/** A web event type (WebEvent.Type). */
export type WebEventType = (typeof WEB_EVENT_TYPES)[number];

/** Matches a web event or an email event; every given property must match. */
export interface EventMatch {
  type: WebEventType | 'EmailOpen' | 'EmailReply' | 'TextReply' | 'TextClick'; name?: string; pathPrefix?: string; formId?: string;
  linkId?: string; emailId?: string;
  /** TextReply only: the reply body contains this, case-insensitive. */
  contains?: string;
}

/** The body the tracking script posts to /p/t/c. Visitor-supplied: every value is data, capped, never interpreted. */
export interface CollectPayload {
  v: 1; vid: string; sid: string; consent: 'granted';
  events: { type: WebEventType; url: string; referrer?: string; name?: string; props?: Record<string, string | number | boolean>; at: number; key: string }[];
  ct?: string;
}
