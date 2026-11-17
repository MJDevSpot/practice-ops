/** Package A.2 (#32): the segment builder keeps rules it cannot show. */
import { describe, expect, it } from 'vitest';
import { fromRule, isReadOnly, OPAQUE_LABEL, toRule, type RuleField } from '../src/app/(app)/marketing/audiences/segments/rule-logic';
import type { SegmentRule } from '../src/marketing/types';

const fields: RuleField[] = [{ name: 'LifecycleStage', label: 'Stage', kind: 'Picklist', options: ['Lead', 'Customer'] }];
const roundTrip = (r: SegmentRule) => toRule(fromRule(r), fields);

const web: SegmentRule = { web: { match: { type: 'pageview', urlContains: '/pricing' } as never, minCount: 3, days: 14 } };
const scoreDim: SegmentRule = { score: { modelId: 'a1b2c3d4-0000-4000-8000-000000000001', dimension: 'fit', op: 'gte', value: 60 } };
const scoreLabel: SegmentRule = { score: { label: 'Hot' } };
const field: SegmentRule = { field: 'LifecycleStage', op: 'eq', value: 'Lead' };

describe('segment builder round trip (#32)', () => {
  it('keeps web and score nodes at the root', () => {
    for (const r of [web, scoreDim, scoreLabel]) expect(roundTrip(r)).toEqual(r);
  });
  it('keeps them nested in all, any and not', () => {
    const tree: SegmentRule = { all: [field, { any: [web, { not: scoreDim }, { not: { all: [scoreLabel, field] } }] }] };
    expect(roundTrip(tree)).toEqual(tree);
  });
  it('does not alias the saved object, so editing the builder cannot change it', () => {
    const src = structuredClone(web);
    const node = fromRule(src);
    (src.web as { days: number }).days = 99;
    expect(toRule(node, fields)).toEqual(web);
  });
  it('marks such nodes read-only with a label', () => {
    expect(fromRule(web).k).toBe('opaque');
    expect(OPAQUE_LABEL).toBe('Set through an agent; kept as is');
  });
});

describe('any node that is not exactly one editable shape stays as is', () => {
  const mixed: Record<string, unknown>[] = [
    { web: web.web, not: { field: 'LifecycleStage', op: 'eq', value: 'Lead' } },
    { field: 'LifecycleStage', op: 'eq', value: 'Lead', score: { label: 'Hot' } },
    { foo: 1 },
    { field: 'LifecycleStage', op: 'eq', value: 'Lead', extra: true },
    { inList: 'abc', foo: 1 },
    { all: [field], any: [field] },
    { engagement: { kind: 'opened', days: 30, extra: 1 } },
  ];
  it('round-trips each unchanged, at the root and nested', () => {
    for (const r of mixed) {
      expect(toRule(fromRule(r), fields)).toEqual(r);
      const nested = { all: [field, { not: r }, { any: [r] }] };
      expect(toRule(fromRule(nested), fields)).toEqual(nested);
    }
  });
  it('says which nodes are read-only', () => {
    for (const r of [...mixed, web]) expect(isReadOnly(fromRule(r))).toBe(true);
    for (const r of [field, { all: [field] }, { not: field }, { inList: 'x' }, { engagement: { kind: 'opened', days: 30 } }]) expect(isReadOnly(fromRule(r))).toBe(false);
  });
});
