import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const piSetup = fileURLToPath(new URL('./test/fixtures/setup-pi.ts', import.meta.url));

export default defineConfig({
  test: {
    // Warm Pi once per worker outside individual test timeouts.
    setupFiles: [piSetup],
    hookTimeout: 60_000,
    // These tests run native tools and SQLite-backed Host fixtures.
    testTimeout: 15_000,
    // Host fixtures open several SQLite stores on each of the four-core Windows CI runners.
    maxWorkers: process.env.CI && process.platform === 'win32' ? 2 : undefined,
  },
});
