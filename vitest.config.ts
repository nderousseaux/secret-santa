import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // The draw test suite loops over many randomized draws; keep it generous.
    testTimeout: 20000,
  },
});
