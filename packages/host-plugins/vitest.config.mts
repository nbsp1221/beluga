import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Warm Pi once per worker outside individual test timeouts.
    setupFiles: ['./test/fixtures/setup-pi.ts'],
    hookTimeout: 60_000,
    // These tests run native tools and SQLite-backed Host fixtures.
    testTimeout: 15_000,
    // Host fixtures open several SQLite stores on each of the four-core Windows CI runners.
    maxWorkers: process.env.CI && process.platform === 'win32' ? 2 : undefined,
  },
});
