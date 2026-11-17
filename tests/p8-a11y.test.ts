import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatScoreRule } from '../src/app/(app)/marketing/scoring/rule-text';
import { SERIES_COLORS } from '../src/components/reports/charts';
import { formErrorText, nextTabIndex, trapTabTarget } from '../src/components/a11y';

const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
};
const contrast = (a: string, b: string) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

/** Reads a colour token from a block of globals.css. */
const css = readFileSync('src/app/globals.css', 'utf8');
const token = (block: string, name: string) => new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6})`).exec(block)?.[1] as string;
const light = css.slice(0, css.indexOf(":root[data-theme='dark']"));
const dark = css.slice(css.indexOf(":root[data-theme='dark']"), css.indexOf('@media (prefers-color-scheme: dark)'));

describe('chart palette', () => {
  const backgrounds = [token(light, 'surface'), token(light, 'cloud'), token(dark, 'surface'), token(dark, 'cloud')];
  it('reads four backgrounds', () => { expect(backgrounds.every((b) => /^#[0-9a-f]{6}$/i.test(b))).toBe(true); });
  for (const colour of SERIES_COLORS) {
    it(`${colour} is at least 3:1 on every chart background`, () => {
      for (const bg of backgrounds) expect(contrast(colour, bg), `${colour} on ${bg}`).toBeGreaterThanOrEqual(3);
    });
  }
  it('keeps the series distinct', () => { expect(new Set(SERIES_COLORS).size).toBe(SERIES_COLORS.length); });
});

describe('tab keyboard model', () => {
  it('moves with arrows, wraps, and jumps with Home and End', () => {
    expect(nextTabIndex('ArrowRight', 0, 4)).toBe(1);
    expect(nextTabIndex('ArrowRight', 3, 4)).toBe(0);
    expect(nextTabIndex('ArrowLeft', 0, 4)).toBe(3);
    expect(nextTabIndex('ArrowLeft', 2, 4)).toBe(1);
    expect(nextTabIndex('Home', 2, 4)).toBe(0);
    expect(nextTabIndex('End', 0, 4)).toBe(3);
    expect(nextTabIndex('Enter', 1, 4)).toBeNull();
  });
});

describe('focus trap', () => {
  it('wraps Tab at the last control and Shift+Tab at the first', () => {
    expect(trapTabTarget(false, 2, 3)).toBe(0);
    expect(trapTabTarget(true, 0, 3)).toBe(2);
    expect(trapTabTarget(false, 0, 3)).toBeNull();
    expect(trapTabTarget(true, 1, 3)).toBeNull();
    expect(trapTabTarget(false, -1, 3)).toBe(0);
    expect(trapTabTarget(false, 0, 0)).toBeNull();
  });
});

describe('dialog error text', () => {
  it('joins the message and the hint', () => {
    expect(formErrorText({ message: 'A deal needs an account or a primary contact.', hint: 'Set AccountId or PrimaryContactId.' })).toBe('A deal needs an account or a primary contact. Set AccountId or PrimaryContactId.');
    expect(formErrorText({ message: 'Nope.' })).toBe('Nope.');
  });
});

describe('score rule text', () => {
  it('describes a field rule', () => {
    expect(formatScoreRule({ field: 'LifecycleStage', op: 'eq', value: 'Lead' })).toBe('Lifecycle stage is Lead');
    expect(formatScoreRule({ field: 'Account.Industry', op: 'in', value: ['Retail', 'Health'] })).toBe('Account industry is one of Retail, Health');
    expect(formatScoreRule({ field: 'Title', op: 'contains', value: 'VP' })).toBe('Title contains VP');
    expect(formatScoreRule({ field: 'Email', op: 'notNull' })).toBe('Email is filled in');
    expect(formatScoreRule({ field: 'Phone', op: 'isNull' })).toBe('Phone is blank');
    expect(formatScoreRule({ field: 'Custom.Seats', op: 'gte', value: 10 })).toBe('Seats is at least 10');
    expect(formatScoreRule({ field: 'CreatedAt', op: 'withinLast', value: { days: 30 } })).toBe('Created at is within the last 30 days');
    expect(formatScoreRule({ field: 'CreatedAt', op: 'olderThan', value: { days: 90 } })).toBe('Created at is older than 90 days');
  });
  it('joins groups with and, or, not', () => {
    expect(formatScoreRule({ all: [{ field: 'Title', op: 'eq', value: 'CEO' }, { field: 'Email', op: 'notNull' }] })).toBe('Title is CEO and Email is filled in');
    expect(formatScoreRule({ any: [{ field: 'A', op: 'eq', value: 'x' }, { all: [{ field: 'B', op: 'eq', value: 'y' }, { field: 'C', op: 'eq', value: 'z' }] }] })).toBe('A is x or (B is y and C is z)');
    expect(formatScoreRule({ not: { field: 'Title', op: 'eq', value: 'CEO' } })).toBe('Not (Title is CEO)');
  });
  it('describes web, engagement, list, segment, journey, sequence, subscription and score nodes', () => {
    expect(formatScoreRule({ web: { match: { type: 'PageView', pathPrefix: '/pricing' }, minCount: 2, days: 30 } })).toBe('Page view on a page starting with /pricing at least 2 times in 30 days');
    expect(formatScoreRule({ engagement: { kind: 'opened', days: 14 } })).toBe('Opened an email in the last 14 days');
    expect(formatScoreRule({ engagement: { kind: 'none', days: 60 } })).toBe('No email activity in the last 60 days');
    expect(formatScoreRule({ inList: 'lst_abc' })).toBe('On a list');
    expect(formatScoreRule({ inSegment: 'seg_abc' })).toBe('In another segment');
    expect(formatScoreRule({ inJourney: 'jrn_abc' })).toBe('In a journey');
    expect(formatScoreRule({ inSequence: 'seq_abc' })).toBe('In a sequence');
    expect(formatScoreRule({ subscription: { state: 'optedOut' } })).toBe('Opted out of marketing');
    expect(formatScoreRule({ score: { dimension: 'fit', op: 'gte', value: 40 } })).toBe('Fit score is at least 40');
    expect(formatScoreRule({ score: { label: 'Hot' } })).toBe('Score label is Hot');
  });
  it('describes an engagement event match (the Engagement dimension)', () => {
    expect(formatScoreRule({ type: 'PageView', pathPrefix: '/pricing' })).toBe('Page view on a page starting with /pricing');
    expect(formatScoreRule({ type: 'FormSubmit', formId: 'frm_1' })).toBe('Form submit, form frm_1');
    expect(formatScoreRule({ type: 'Custom', name: 'webinar_attended' })).toBe('Custom event webinar_attended');
    expect(formatScoreRule({ type: 'EmailClick' })).toBe('Email click');
  });
  it('never returns raw JSON for unknown shapes', () => {
    expect(formatScoreRule({ weird: 1 })).toBe('A rule this screen cannot describe');
    expect(formatScoreRule(null)).toBe('No condition');
    expect(formatScoreRule('x')).toBe('A rule this screen cannot describe');
  });
});
