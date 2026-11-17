import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
// Package 6.L load runs (tests/load/*.full.test.ts). Not part of `npm run check`; one worker, long timeouts.
export default defineConfig({
  root: resolve(__dirname, '../..'),
  test: { include: ['tests/load/**/*.full.test.ts'], testTimeout: 3_600_000, hookTimeout: 600_000, maxWorkers: 1 },
});
