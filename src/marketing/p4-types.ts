/** Types shared across the Phase 4 text packages (PM-owned). Changing one needs the PM. */
export { STOP_WORDS, START_WORDS, HELP_WORDS } from './p4-objects';

/** A text as handed to the provider. `to` and `from` are E.164. */
export interface OutboundText { from: string; to: string; body: string; statusCallback: string; tags: Record<string, string> }
export interface SegmentCount { encoding: 'Gsm7' | 'Ucs2'; chars: number; segments: number; perSegment: number; unicodeChars: string[] }
export interface ParsedPhone { e164: string; country: 'US' | 'CA' | 'OTHER'; areaCode?: string; timeZone?: string }
/** Twilio's inbound message webhook parameters (form-encoded). Other parameters Twilio posts pass through. */
export interface TwilioInbound {
  MessageSid: string; AccountSid: string; From: string; To: string; Body: string; NumMedia: string;
  OptOutType?: 'STOP' | 'START' | 'HELP'; [k: string]: string | undefined;
}
/** Twilio's status callback parameters (form-encoded). */
export interface TwilioStatus {
  MessageSid: string; MessageStatus: 'queued' | 'sending' | 'sent' | 'delivered' | 'undelivered' | 'failed' | 'read';
  ErrorCode?: string; To: string; From: string; AccountSid: string; [k: string]: string | undefined;
}
export type TextKeyword = 'Stop' | 'Start' | 'Help';
