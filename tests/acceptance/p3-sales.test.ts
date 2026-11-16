/**
 * Phase 3 acceptance check 5 (package 3.X): behaviour to sales. A "visited pricing twice in 14 days" segment and a
 * scoring label "Hot" each trigger a CRM rule that creates a deal and notifies the contact's owner. Decay later drops
 * the label, and nothing fires again.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { activateAutomation, createAutomation } from '../../src/automation/versions';
import { rows, type Row } from '../../src/db/client';
import { identify } from '../../src/marketing/identity';
import { decayScores, saveScoreRule } from '../../src/marketing/scoring';
import { refreshSegment } from '../../src/marketing/segments';
import { create, update } from '../../src/platform/records';
import { addUser } from '../helpers';
import { at, D, H, MIN, NOW, restoreEnv, setEnv, setup, SYS, type Kit } from './kit';
import { browser, chain, enableTracking, restoreP3Env, runsOf, setP3Env, SITE } from './p3-helpers';

let k: Kit;
beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  await enableTracking(k.ctx);
});
afterAll(() => { restoreP3Env(); restoreEnv(); });

describe('behaviour to sales', () => {
  it('pricing-twice segment and a Hot label each create a deal and notify the owner; decay drops the label', async () => {
    const { ctx } = k;
    const db = k.w.handle.db;
    const { user: rep } = await addUser(k.w, 'Rhea', 'Sales');
    const [stage] = await rows<{ pid: string; sid: string }>(db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
      join "pipeline_stage" s on s."pipeline_id" = p."id" where p."name" = 'Sales' and s."name" = 'Qualification' and not s."is_deleted"`);
    const salesGraph = (why: string) => chain(
      { id: 'deal', type: 'create_deal', config: { pipelineId: stage!.pid, stageId: stage!.sid, name: `${why}: {{ contact.LastName }}` } },
      { id: 'tell', type: 'notify', config: { ownerRole: 'record_owner', message: `${why}: new deal for your contact` } },
    );

    // Scoring: a webinar attendance is 30 engagement points for 7 days; 50 or more is Hot.
    const [model] = await rows<{ id: string }>(db, sql`select "id" from "scoring_model" where "is_default" and not "is_deleted"`);
    await update(ctx, 'ScoringModel', model!.id, { Thresholds: [{ label: 'Hot', fitMin: 0, engagementMin: 50 }] }, SYS);
    await saveScoreRule(ctx, { modelId: model!.id, name: 'Webinar attended', dimension: 'Engagement', rule: { type: 'Custom', name: 'webinar_attended' }, points: 30, decayDays: 7 });

    // The segment, and the two CRM rules.
    const seg = (await create(ctx, 'Segment', { Name: 'Pricing twice in 14 days', Rules: { web: { match: { type: 'PageView', pathPrefix: '/pricing' }, minCount: 2, days: 14 } } })).Id as string;
    const bySegment = (await activateAutomation(ctx, (await createAutomation(ctx, {
      name: 'Pricing interest to deal', kind: 'Rule', subjectType: 'Contact', triggers: [{ id: 'seg', kind: 'segment.entered', segmentId: seg }], graph: salesGraph('Pricing interest'),
    })).Id as string)).Id as string;
    const byLabel = (await activateAutomation(ctx, (await createAutomation(ctx, {
      name: 'Hot lead to deal', kind: 'Rule', subjectType: 'Contact', triggers: [{ id: 'hot', kind: 'record.changed', object: 'Contact', field: 'ScoreLabel', to: 'Hot' }],
      graph: salesGraph('Hot lead'),
    })).Id as string)).Id as string;

    const x = await create(ctx, 'Contact', { FirstName: 'Xavi', LastName: 'Pricing', Email: 'xavi@wingtip.example', OwnerId: rep.Id }, SYS);
    const y = await create(ctx, 'Contact', { FirstName: 'Yara', LastName: 'Webinar', Email: 'yara@wingtip.example', OwnerId: rep.Id }, SYS);
    const bx = browser(db);
    const by = browser(db);
    await identify(ctx, { visitorId: bx.vid, contactId: x.Id as string, by: 'Form', at: at(-10 * D) });
    await identify(ctx, { visitorId: by.vid, contactId: y.Id as string, by: 'Form', at: at(-10 * D) });

    // X views pricing twice in 14 days (and a bot with X's cookie does not count); Y attends two webinars.
    await bx.view(`${SITE}/pricing`, at(-5 * D));
    await bx.view(`${SITE}/blog/pricing-models`, at(-4 * D)); // not under /pricing
    await bx.view(`${SITE}/pricing/enterprise`, at(-2 * D));
    await by.send([{ type: 'Custom', name: 'webinar_attended', url: `${SITE}/webinars/q4-planning` }], at(-3 * D));
    await by.view(`${SITE}/pricing`, at(-3 * D + H)); // once only: not in the segment
    await by.send([{ type: 'Custom', name: 'webinar_attended', url: `${SITE}/webinars/forecasting` }], at(-D));

    const contact = async (id: unknown) => (await rows<Row>(db, sql`select * from "contact" where "id" = ${id}`))[0]!;
    expect((await contact(y.Id)).score_label).toBe('Hot');
    expect((await contact(x.Id)).score_label ?? null).toBeNull();
    expect(await refreshSegment(ctx, seg, NOW)).toMatchObject({ entered: 1, total: 1 });

    await matchSignals(ctx, { now: at(MIN) });
    await tickAutomations(ctx, { now: at(MIN) });
    const dealsOf = (cid: unknown) => rows<Row>(db, sql`select * from "deal" where "primary_contact_id" = ${cid} and not "is_deleted"`);
    const notes = (msg: string) => rows<Row>(db, sql`select "user_id", "target_type", "target_id" from "notification" where "title" = ${msg}`);

    expect((await runsOf(db, bySegment)).map((r) => [r.subject_id, r.status])).toEqual([[x.Id, 'Completed']]);
    const [signal] = await rows<Row>(db, sql`select "status", "payload" from "automation_signal" where "kind" = 'record.changed' and "subject_id" = ${y.Id}`);
    expect(signal, 'the Hot label emitted one record.changed signal').toBeDefined();
    expect(signal!.status, 'the ScoreLabel signal matched the Hot rule').toBe('Matched');
    expect((await runsOf(db, byLabel)).map((r) => [r.subject_id, r.status])).toEqual([[y.Id, 'Completed']]);
    const dx = await dealsOf(x.Id);
    const dy = await dealsOf(y.Id);
    expect(dx.map((d) => d.name)).toEqual(['Pricing interest: Pricing']);
    expect(dy.map((d) => d.name)).toEqual(['Hot lead: Webinar']);
    expect(dx[0]).toMatchObject({ pipeline_id: stage!.pid, stage_id: stage!.sid });
    expect(await notes('Pricing interest: new deal for your contact')).toEqual([{ user_id: rep.Id, target_type: 'Contact', target_id: x.Id }]);
    expect(await notes('Hot lead: new deal for your contact')).toEqual([{ user_id: rep.Id, target_type: 'Contact', target_id: y.Id }]);

    // Running the jobs again changes nothing.
    await refreshSegment(ctx, seg, at(2 * MIN));
    await matchSignals(ctx, { now: at(3 * MIN) });
    await tickAutomations(ctx, { now: at(3 * MIN) });
    expect(await dealsOf(x.Id)).toHaveLength(1);
    expect(await dealsOf(y.Id)).toHaveLength(1);

    // Decay: a week after the first webinar its points expire and the label drops; nothing fires again.
    expect((await decayScores(ctx, at(5 * D))).contacts).toBeGreaterThanOrEqual(1);
    const yy = await contact(y.Id);
    expect(yy.score_label ?? null).toBeNull();
    expect(yy.engagement_score).toBe(30);
    await matchSignals(ctx, { now: at(5 * D + MIN) });
    await tickAutomations(ctx, { now: at(5 * D + MIN) });
    expect(await dealsOf(y.Id)).toHaveLength(1);
    expect(await runsOf(db, byLabel)).toHaveLength(1);
  });
});
