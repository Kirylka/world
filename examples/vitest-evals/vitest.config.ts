import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['**/*.eval.ts'],
    exclude: ['node_modules/**'],
    setupFiles: ['./setup.ts'],
    // Each case starts a fresh World and runs the agent as its own process.
    testTimeout: 60_000,
    reporters: ['vitest-evals/reporter'],
  },
});
