import { defineConfig } from 'vitest/config';
// Each test file runs its own in-memory Postgres (PGlite, ~100 MB); more than four at once crashed workers on a 12-core dev machine.
export default defineConfig({ test: { include: ['tests/**/*.test.ts'], exclude: ['tests/**/*.full.test.ts', '**/node_modules/**'], testTimeout: 30000, hookTimeout: 60000, maxWorkers: 4 } });
