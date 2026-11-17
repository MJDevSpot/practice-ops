/**
 * Synthetic seed for the load test (package 6.L). Every row id starts with `ld_`, every address is at example.test,
 * every phone is a 555-01xx number. Set-based `insert ... select ... from generate_series` in chunks; nothing here reads
 * existing rows except by those synthetic ids.
 *
 * Ceiling (scale 1): 250,000 contacts, 1,000,000 sends over one month in 10 broadcasts with their message events,
 * 10,000,000 web events over 13 months, 10,000 waiting automation runs with three step logs each. A heavy contact
 * (`ld_con1`) gets every broadcast plus 4,000 extra sends, 50,000 web events, a waiting run and 200 activities.
 */
import { sql } from 'drizzle-orm';
import type { Db } from '../../src/db/client';

export interface SeedIds { emailId: string; versionId: string; domainId: string; typeId: string; campaignId: string; broadcastIds: string[]; listId: string }
export interface Sizes { contacts: number; accounts: number; sends: number; broadcasts: number; perBroadcast: number; heavySends: number; visitors: number;
  webEvents: number; heavyWeb: number; runs: number; listMembers: number; activities: number }

export function sizes(scale: number): Sizes {
  const r = (n: number) => Math.max(1, Math.round(n * scale));
  const contacts = r(250_000);
  const broadcasts = 10;
  const perBroadcast = Math.min(contacts, Math.floor(r(1_000_000) / broadcasts));
  return {
    contacts, accounts: Math.max(1, Math.round(contacts / 10)), broadcasts, perBroadcast, sends: perBroadcast * broadcasts, heavySends: r(4_000),
    visitors: contacts * 2, webEvents: r(10_000_000), heavyWeb: r(50_000), runs: r(10_000), listMembers: Math.min(contacts, r(100_000)), activities: 200,
  };
}

const DAY = 86_400;
/** Runs `make(from, to)` over 1..n in chunks. */
async function chunks(db: Db, n: number, size: number, make: (from: number, to: number) => string, log: (s: string) => void, label: string) {
  for (let from = 1; from <= n; from += size) {
    const to = Math.min(n, from + size - 1);
    await db.execute(sql.raw(make(from, to)));
    if (n > size) log(`${label} ${to}/${n}`);
  }
}

/** Seeds every synthetic table at `now`. Returns per-table seconds. */
export async function seed(db: Db, now: Date, z: Sizes, ids: SeedIds, log: (s: string) => void, chunk = 50_000): Promise<Record<string, number>> {
  const N = `'${now.toISOString()}'::timestamptz`;
  const took: Record<string, number> = {};
  const step = async (name: string, fn: () => Promise<void>) => { const t = Date.now(); await fn(); took[name] = Math.round((Date.now() - t) / 100) / 10; log(`seed ${name}: ${took[name]}s`); };

  await step('account', () => chunks(db, z.accounts, chunk, (a, b) => `insert into "account" ("id", "name", "created_date", "last_modified_date", "system_modstamp", "industry", "type")
    select 'ld_acc' || g, 'Load account ' || g, ${N} - (g % 700) * interval '1 day', ${N}, ${N}, (array['Software','Health','Retail','Finance','Education'])[g % 5 + 1], 'Prospect'
    from generate_series(${a}, ${b}) g`, log, 'account'));

  await step('contact', () => chunks(db, z.contacts, chunk, (a, b) => `insert into "contact" ("id", "name", "created_date", "last_modified_date", "system_modstamp", "account_id",
      "first_name", "last_name", "email", "phone", "lifecycle_stage", "source", "time_zone", "sends_since_engagement", "fit_score", "engagement_score", "score_label", "custom")
    select 'ld_con' || g, 'Load Person' || g, ${N} - (g % 700) * interval '1 day', ${N}, ${N}, 'ld_acc' || (g % ${z.accounts} + 1),
      'Load', 'Person' || g, 'ld' || g || '@example.test', case when g = 1 then '+15125550100' end,
      (array['Subscriber','Lead','Qualified','Opportunity','Customer'])[g % 5 + 1], 'Import',
      (array['America/Chicago','America/New_York','America/Los_Angeles','Europe/London'])[g % 4 + 1], g % 7, g % 100, (g * 7) % 100,
      (array['Cold','Warm','Hot'])[g % 3 + 1], jsonb_build_object('Tier', (array['Gold','Silver','Bronze'])[g % 3 + 1])
    from generate_series(${a}, ${b}) g`, log, 'contact'));

  await step('consent_suppression', async () => {
    // A third of contacts opted in once; one in a hundred is suppressed (the gate reads both by address).
    await chunks(db, z.contacts, chunk, (a, b) => `insert into "consent_event" ("id", "created_date", "contact_id", "email_address", "subscription_type_id", "action", "source", "wording", "occurred_at")
      select 'ld_ce' || g, ${N} - (g % 600) * interval '1 day', 'ld_con' || g, 'ld' || g || '@example.test', '${ids.typeId}', 'OptIn', 'Form', 'Load test opt-in wording', ${N} - (g % 600) * interval '1 day'
      from generate_series(${a}, ${b}) g where g % 3 = 0`, log, 'consent');
    await db.execute(sql.raw(`insert into "suppression" ("id", "created_date", "email_address", "reason")
      select 'ld_sup' || g, ${N} - (g % 300) * interval '1 day', 'ld' || g || '@example.test', 'HardBounce' from generate_series(1, ${z.contacts}) g where g % 100 = 37`));
  });

  await step('list_member', () => chunks(db, z.listMembers, chunk, (a, b) => `insert into "list_member" ("id", "created_date", "list_id", "contact_id", "added_at", "source")
    select 'ld_lm' || g, ${N} - interval '40 days', '${ids.listId}', 'ld_con' || g, ${N} - interval '40 days', 'Import' from generate_series(${a}, ${b}) g`, log, 'list'));

  // ── Sends: broadcast k went out (28 - 3(k-1)) days ago, one contact every 50 ms; 1% blocked by the frequency cap. ───
  const h = (idExpr: string) => `(abs(hashtext(${idExpr})) % 10000)`;
  await step('send', async () => {
    for (let k = 1; k <= z.broadcasts; k++) {
      const base = `(${N} - interval '${28 - 3 * (k - 1)} days')`;
      const bid = ids.broadcastIds[k - 1]!;
      await chunks(db, z.perBroadcast, chunk, (a, b) => {
        const sid = `'ld_snd${k}_' || g`;
        const at = `(${base} + g * interval '50 milliseconds')`;
        const hh = h(sid);
        // Broadcast k starts (k-1) * perBroadcast contacts further on, so the month's sends spread evenly over all contacts.
        const cg = `(((g - 1 + ${(k - 1) * z.perBroadcast}) % ${z.contacts}) + 1)`;
        return `insert into "send" ("id", "created_date", "contact_id", "to_address", "origin", "broadcast_id", "email_id", "email_version_id", "class", "channel",
            "subscription_type_id", "sending_domain_id", "status", "block_reason", "scheduled_for", "sending_at", "sent_at", "provider_message_id", "delivered_at",
            "first_open_at", "first_click_at", "bounced_at", "bounce_type", "complained_at", "unsubscribed_at", "dedupe_key", "medium")
          select ${sid}, ${base} - interval '1 hour', 'ld_con' || ${cg}, 'ld' || ${cg} || '@example.test', 'Broadcast', '${bid}', '${ids.emailId}', '${ids.versionId}', 'Marketing', 'Ses',
            '${ids.typeId}', '${ids.domainId}', case when g % 100 = 50 then 'Blocked' else 'Sent' end, case when g % 100 = 50 then 'frequency_cap' end,
            ${base}, case when g % 100 <> 50 then ${at} end, case when g % 100 <> 50 then ${at} end, case when g % 100 <> 50 then 'ld-pm-' || ${sid} end,
            case when g % 100 <> 50 and ${hh} >= 200 then ${at} + interval '1 minute' end,
            case when g % 100 <> 50 and ${hh} between 200 and 3199 then ${at} + interval '2 hours' end,
            case when g % 100 <> 50 and ${hh} between 200 and 599 then ${at} + interval '3 hours' end,
            case when g % 100 <> 50 and ${hh} < 200 then ${at} + interval '1 minute' end, case when g % 100 <> 50 and ${hh} < 200 then 'Hard' end,
            case when g % 100 <> 50 and ${hh} between 600 and 604 then ${at} + interval '1 day' end,
            case when g % 100 <> 50 and ${hh} between 605 and 624 then ${at} + interval '1 day' end,
            'ld:b:${k}:' || g, 'Email'
          from generate_series(${a}, ${b}) g`;
      }, log, `send b${k}`);
    }
    // The heavy contact: extra sends across the month, attached round-robin to the broadcasts.
    const sid = `'ld_hv' || g`;
    const at = `(${N} - ((g * 7919) % (28 * ${DAY})) * interval '1 second')`;
    const hh = h(sid);
    await db.execute(sql.raw(`insert into "send" ("id", "created_date", "contact_id", "to_address", "origin", "broadcast_id", "email_id", "email_version_id", "class", "channel",
        "subscription_type_id", "sending_domain_id", "status", "scheduled_for", "sending_at", "sent_at", "provider_message_id", "delivered_at", "first_open_at", "first_click_at",
        "bounced_at", "dedupe_key", "medium")
      select ${sid}, ${at} - interval '1 hour', 'ld_con1', 'ld1@example.test', 'Broadcast', (array[${ids.broadcastIds.map((b) => `'${b}'`).join(',')}])[g % ${z.broadcasts} + 1],
        '${ids.emailId}', '${ids.versionId}', 'Marketing', 'Ses', '${ids.typeId}', '${ids.domainId}', 'Sent', ${at}, ${at}, ${at}, 'ld-pm-' || ${sid},
        case when ${hh} >= 200 then ${at} + interval '1 minute' end, case when ${hh} between 200 and 3199 then ${at} + interval '2 hours' end,
        case when ${hh} between 200 and 599 then ${at} + interval '3 hours' end, case when ${hh} < 200 then ${at} + interval '1 minute' end, 'ld:hv:' || g, 'Email'
      from generate_series(1, ${z.heavySends}) g`));
  });

  // ── Message events, per broadcast: Delivered 98%, Bounced 2%, Opened 30% (a third machine opens), Clicked 4% (a tenth bots),
  //    Complained 0.05%, Unsubscribed 0.2%. Times follow the Send's denormalised columns. ────────────────────────────────
  await step('message_event', async () => {
    const kinds: [string, string, string, string, string][] = [
      // [code, type, time column, is_bot expr, is_machine_open expr]
      ['D', 'Delivered', 'delivered_at', 'null', 'null'],
      ['B', 'Bounced', 'bounced_at', 'null', 'null'],
      ['O', 'Opened', 'first_open_at', 'false', `(abs(hashtext(s."id")) % 3 = 0)`],
      ['C', 'Clicked', 'first_click_at', `(abs(hashtext(s."id")) % 10 = 0)`, 'false'],
      ['X', 'Complained', 'complained_at', 'null', 'null'],
      ['U', 'Unsubscribed', 'unsubscribed_at', 'null', 'null'],
    ];
    for (const bid of ids.broadcastIds) {
      for (const [c, type, colName, bot, machine] of kinds) {
        await db.execute(sql.raw(`insert into "message_event" ("id", "created_date", "send_id", "contact_id", "type", "bounce_type", "link_index", "is_bot", "is_machine_open",
            "source", "provider_event_id", "occurred_at")
          select 'ld_me${c}_' || s."id", s."${colName}", s."id", s."contact_id", '${type}', ${type === 'Bounced' ? `'Hard'` : 'null'}, ${type === 'Clicked' ? '0' : 'null'},
            ${bot}, ${machine}, 'Ses', 'ld-pe${c}-' || s."id", s."${colName}"
          from "send" s where s."broadcast_id" = '${bid}' and s."id" like 'ld\\_%' and s."${colName}" is not null`));
      }
      log(`message_event ${bid}`);
    }
  });

  await step('visitor', () => chunks(db, z.visitors, chunk, (a, b) => `insert into "visitor" ("id", "created_date", "visitor_id", "contact_id", "first_seen_at", "last_seen_at", "identified_at", "identified_by")
    select 'ld_vis' || g, ${N} - interval '395 days', 'ldv' || g, case when g % 5 < 2 then 'ld_con' || (((g - 1) / 2) % ${z.contacts} + 1) end,
      ${N} - interval '395 days', ${N}, case when g % 5 < 2 then ${N} - interval '300 days' end, case when g % 5 < 2 then 'Form' end
    from generate_series(${a}, ${b}) g`, log, 'visitor'));

  // ── Web events over 13 months (395 days), spread pseudo-randomly; 3% bots; identified visitors carry their contact. ───
  const web = (idPrefix: string, visitorExpr: string, contactExpr: string, n: number, label: string) => chunks(db, n, chunk, (a, b) => {
    const at = `(${N} - ((g::bigint * 7919) % (395 * ${DAY})) * interval '1 second')`;
    return `insert into "web_event" ("id", "created_date", "visitor_id", "contact_id", "session_id", "type", "name", "url", "path", "properties", "is_bot", "source", "event_key", "occurred_at", "received_at")
      select '${idPrefix}' || g, ${at}, ${visitorExpr}, ${contactExpr}, 'ld_ses' || (g / 6),
        case when g % 100 < 80 then 'PageView' when g % 100 < 88 then 'LinkClick' when g % 100 < 93 then 'FormView' when g % 100 < 94 then 'FormSubmit'
          when g % 100 < 98 then 'EmailClick' else 'Download' end,
        'Load event', 'https://example.test' || case when g % 300 < 10 then '/pricing' else '/blog/' || (g % 300) end,
        case when g % 300 < 10 then '/pricing' else '/blog/' || (g % 300) end,
        case when g % 100 between 88 and 93 then jsonb_build_object('formId', 'ld_frm' || (g % 5)) else '{}'::jsonb end,
        (g % 33 = 0), 'Script', '${idPrefix}' || g, ${at}, ${at}
      from generate_series(${a}, ${b}) g`;
  }, log, label);
  await step('web_event', async () => {
    const v = `((g % ${z.visitors}) + 1)`;
    await web('ld_we', `'ldv' || ${v}`, `case when ${v} % 5 < 2 then 'ld_con' || (((${v} - 1) / 2) % ${z.contacts} + 1) end`, z.webEvents, 'web');
    await db.execute(sql.raw(`insert into "visitor" ("id", "created_date", "visitor_id", "contact_id", "first_seen_at", "identified_at", "identified_by")
      values ('ld_vis_heavy', ${N} - interval '395 days', 'ldv_heavy', 'ld_con1', ${N} - interval '395 days', ${N} - interval '390 days', 'Form')`));
    await web('ld_wh', `'ldv_heavy'`, `'ld_con1'`, z.heavyWeb, 'web heavy');
  });

  await step('automation', async () => {
    await chunks(db, z.runs, chunk, (a, b) => `insert into "automation_run" ("id", "created_date", "automation_id", "subject_type", "subject_id", "contact_id", "status",
        "current_step_id", "wake_at", "entry_number", "entered_at")
      select 'ld_run' || g, ${N} - interval '2 days', 'ld_aut1', 'Contact', 'ld_con' || g, 'ld_con' || g, 'Waiting', 'w', ${N} + interval '1 day', 1, ${N} - interval '2 days'
      from generate_series(${a}, ${b}) g`, log, 'run');
    await chunks(db, z.runs, chunk, (a, b) => `insert into "automation_step_log" ("id", "created_date", "run_id", "automation_id", "step_id", "version_number", "outcome",
        "detail", "occurred_at", "step_key")
      select 'ld_asl' || g || '_' || k, ${N} - interval '2 days' + k * interval '1 minute', 'ld_run' || g, 'ld_aut1', (array['m','w','f'])[k], 1,
        case when k = 2 then 'Waiting' else 'Done' end, 'Load step', ${N} - interval '2 days' + k * interval '1 minute', 'ld_asl' || g || '_' || k
      from generate_series(${a}, ${b}) g, generate_series(1, 3) k`, log, 'step log');
  });

  await step('activity', async () => {
    await db.execute(sql.raw(`insert into "activity" ("id", "name", "created_date", "last_modified_date", "system_modstamp", "type", "status", "completed_at", "body", "direction")
      select 'ld_act' || g, 'Load call ' || g, ${N} - g * interval '1 day', ${N}, ${N}, 'Call', 'Completed', ${N} - g * interval '1 day', 'Load test call notes ' || g, 'Outbound'
      from generate_series(1, ${z.activities}) g`));
    await db.execute(sql.raw(`insert into "activity_link" ("id", "name", "created_date", "last_modified_date", "system_modstamp", "activity_id", "target_type", "target_id")
      select 'ld_al' || g, 'Load link ' || g, ${N}, ${N}, ${N}, 'ld_act' || g, 'Contact', 'ld_con1' from generate_series(1, ${z.activities}) g`));
  });
  return took;
}
