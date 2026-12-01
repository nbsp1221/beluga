import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const piSetup = fileURLToPath(new URL('./test/fixtures/setup-pi.ts', import.meta.url));
const windowsCi = Boolean(process.env.CI) && process.platform === 'win32';

export default defineConfig({
  test: {
    // Warm Pi once per worker outside individual test timeouts.
    setupFiles: [piSetup],
    hookTimeout: 60_000,
    // Multi-turn SQLite/filesystem Host fixtures contend with Defender I/O spikes on Windows CI.
    testTimeout: windowsCi ? 30_000 : 15_000,
    // Host fixtures open several SQLite stores on each of the four-core Windows CI runners.
    maxWorkers: windowsCi ? 2 : undefined,
  },
});
