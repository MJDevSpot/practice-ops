import { need } from '../../../platform/context';
import { marketing, OpsError, records, type Ctx } from '../../../services';

/** What the Website tracking settings section does, with the caller's context passed in. Needs marketing.configure to change anything. */
type Row = Record<string, unknown>;

export interface TrackingInput { enabled: boolean; allowedHosts: string; cookieDomain: string; retentionDays: number; respectDoNotTrack: boolean }

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/;
const bad = (m: string, hint?: string) => new OpsError('VALIDATION', m, hint);

/** The embed snippet for a site: the script tag, and the call a cookie banner makes once the visitor agrees. */
export function trackingSnippet(base: string): string {
  const b = base.replace(/\/+$/, '');
  return `<script src="${b}/p/t/s.js" async></script>\n<script>\n  // Call this from your cookie banner after the visitor agrees to analytics cookies:\n  ops('consent','granted');\n</script>`;
}

/** The tracking settings row and the embed snippet (marketing.view). */
export async function trackingView(ctx: Ctx): Promise<{ settings: Row; snippet: string }> {
  need(ctx, 'marketing.view', 'see tracking settings');
  const [settings, base] = await Promise.all([marketing.trackingSettingsRow(ctx), marketing.tokens.linksBase(ctx).catch(() => 'https://your-links-host')]);
  return { settings, snippet: trackingSnippet(base) };
}

/** Saves the tracking settings (marketing.configure). Hosts are one per line, bare names without a scheme or path. */
export async function saveTrackingOp(ctx: Ctx, input: TrackingInput): Promise<Row> {
  need(ctx, 'marketing.configure', 'change tracking settings');
  const hosts = [...new Set(String(input.allowedHosts ?? '').split(/[\n,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean))];
  for (const h of hosts) if (!HOST.test(h)) throw bad(`"${h.slice(0, 80)}" is not a host name.`, 'Use bare names such as www.example.com, one per line.');
  if (input.enabled && hosts.length === 0) throw bad('Tracking needs at least one allowed host.', 'Add the site names that may send events.');
  const days = input.retentionDays;
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw bad('Keep website data for 1 to 3,650 days.');
  const cookieDomain = String(input.cookieDomain ?? '').trim().toLowerCase();
  if (cookieDomain && !HOST.test(cookieDomain.replace(/^\./, ''))) throw bad('The cookie domain is not a host name.', 'Use a name such as .example.com.');
  const row = await marketing.trackingSettingsRow(ctx);
  return records.update(ctx, 'TrackingSettings', row.Id as string, {
    Enabled: !!input.enabled, AllowedHosts: hosts, CookieDomain: cookieDomain || null, RetentionDays: days, RespectDoNotTrack: !!input.respectDoNotTrack,
  });
}
