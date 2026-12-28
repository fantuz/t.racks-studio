import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'deploy/*/*.test.ts'],
    environment: 'node',
    // The complete EEPROM and proxy rehearsals are intentionally sequential.
    // Windows timers need more headroom than the Linux CI runners, while the
    // default ceiling remains strict everywhere else.
    testTimeout: process.platform === 'win32' ? 30_000 : 5_000,
  },
});
