/**
 * Phase 7 X, fix 1 (advisor): the nested audience-rule objects of the block document are strict. An unknown key inside
 * visibility, an AudienceRule, a variant or a subject variant is refused with a message that names the key and says
 * where it was, never stripped (a dropped `shwo` would show hidden content to everyone).
 */
import { describe, expect, it } from 'vitest';
import { blockDocumentSchema } from '../src/marketing/render';

const footer = { type: 'footer', props: {} };
const RULE = { segmentIds: ['seg_1'] };
/** A document with one text block `a` carrying `extra`, a footer, and optional document-level fields. */
const doc = (extra: Record<string, unknown>, top: Record<string, unknown> = {}) =>
  ({ version: 1, root: ['a', 'f'], blocks: { a: { type: 'text', props: { html: '<p>x</p>' }, ...extra }, f: footer }, ...top });
function messages(input: unknown): string[] {
  const r = blockDocumentSchema.safeParse(input);
  expect(r.success).toBe(false);
  return r.error!.issues.map((i) => i.message);
}
/** The one message naming `key`, with where it was and the allowed keys. */
function refused(input: unknown, where: RegExp, key: string, allowed: string): void {
  const m = messages(input).find((x) => x.includes(`"${key}"`));
  expect(m, JSON.stringify(messages(input))).toBeDefined();
  expect(m).toMatch(where);
  expect(m).toContain(`unknown key "${key}"`);
  expect(m).toContain(`allowed: ${allowed}`);
}

describe('nested audience rules refuse unknown keys, naming the key', () => {
  it('inside visibility', () => {
    refused(doc({ visibility: { show: RULE, shwo: RULE } }), /visibility/i, 'shwo', 'show, hide');
  });

  it('inside an AudienceRule, in visibility, a variant and a subject variant', () => {
    refused(doc({ visibility: { show: { segmentIds: ['seg_1'], segmentId: 'seg_2' } } }), /audience rule/i, 'segmentId', 'segmentIds, listIds, lifecycleStages');
    refused(doc({ visibility: { hide: { lifecycleStage: ['Lead'] } } }), /audience rule/i, 'lifecycleStage', 'segmentIds, listIds, lifecycleStages');
    refused(doc({ variants: [{ key: 'v', when: { listIds: ['lst_1'], listId: 'lst_2' }, props: { html: '<p>v</p>' } }] }), /audience rule/i, 'listId',
      'segmentIds, listIds, lifecycleStages');
    refused(doc({}, { subjectVariants: [{ key: 's', when: { segmentIds: ['seg_1'], stages: ['Lead'] }, subject: 'Hi' }] }), /audience rule/i, 'stages',
      'segmentIds, listIds, lifecycleStages');
  });

  it('inside a variant', () => {
    refused(doc({ variants: [{ key: 'v', when: RULE, props: { html: '<p>v</p>' }, prop: {} }] }), /variant/i, 'prop', 'key, when, props');
  });

  it('inside a subject variant', () => {
    refused(doc({}, { subjectVariants: [{ key: 's', when: RULE, subject: 'Hi', preview: 'Read on' }] }), /subject variant/i, 'preview',
      'key, when, subject, previewText');
  });

  it('a long unknown key is cut in the message', () => {
    const long = 'x'.repeat(500);
    const m = messages(doc({ visibility: { show: RULE, [long]: 1 } })).join(' ');
    expect(m).toContain(`"${'x'.repeat(40)}"`);
    expect(m).not.toContain('x'.repeat(41));
  });

  it('every valid key still parses', () => {
    const ok = blockDocumentSchema.safeParse(doc(
      { visibility: { show: { segmentIds: ['seg_1'], listIds: ['lst_1'], lifecycleStages: ['Lead'] }, hide: { listIds: ['lst_2'] } },
        variants: [{ key: 'v', when: { lifecycleStages: ['Customer'] }, props: { html: '<p>v</p>' } }] },
      { subjectVariants: [{ key: 's', when: RULE, subject: 'Hi', previewText: 'Read on' }] },
    ));
    expect(ok.success, JSON.stringify(ok.error?.issues)).toBe(true);
  });
});
