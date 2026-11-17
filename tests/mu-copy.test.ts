import { describe, expect, it } from 'vitest';
import { formatDuration, describeStep } from '../src/components/automation/graph';

describe('formatDuration', () => {
  it.each([[4320, '3 days'], [1440, '1 day'], [120, '2 hours'], [90, '90 minutes'], [60, '1 hour'], [1, '1 minute']])('%i -> %s', (n, s) => {
    expect(formatDuration(n)).toBe(s);
  });
  it('wait step summary uses it', () => {
    expect(describeStep({ id: 'w', type: 'wait', config: { minutes: 4320 } } as never, () => '')).toBe('3 days');
  });
});
