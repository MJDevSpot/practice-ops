import { defineConfig } from 'vitest/config';
// Phase 2 full-scale acceptance runs (the 100,000-send simulation). Not part of `npm run check`; the PM runs it before go/no-go.
export default defineConfig({ test: { include: ['tests/acceptance/**/*.full.test.ts'], testTimeout: 3_600_000, hookTimeout: 600_000, maxWorkers: 1 } });
