import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('.', import.meta.url));
const piSetup = fileURLToPath(new URL('./test/fixtures/setup-pi.ts', import.meta.url));
const windowsCi = Boolean(process.env.CI) && process.platform === 'win32';

const unitTests = [
  'src/**/*.test.ts',
  'test/auth.test.ts',
  'test/desktop-auth.test.ts',
  'test/http-routes.test.ts',
  'test/model-providers.test.ts',
  'test/workspace.test.ts',
];

const platformIntegrationTests = [
  'test/agent-instructions.test.ts',
  'test/pi-tools.test.ts',
  'test/workspace-read.test.ts',
];

const harnessTestConfig = {
  // Warm Pi once per worker outside individual test timeouts.
  setupFiles: [piSetup],
  hookTimeout: 60_000,
  // Multi-turn SQLite/filesystem Host fixtures contend with Defender I/O spikes on Windows CI.
  testTimeout: windowsCi ? 30_000 : 15_000,
};

export default defineConfig({
  test: {
    // Host fixtures open several SQLite stores on each of the four-core Windows CI runners.
    maxWorkers: windowsCi ? 2 : undefined,
    projects: [
      {
        root,
        test: {
          name: 'unit',
          include: unitTests,
          testTimeout: 15_000,
        },
      },
      {
        root,
        test: {
          name: 'integration-platform',
          include: platformIntegrationTests,
          ...harnessTestConfig,
        },
      },
      {
        root,
        test: {
          name: 'integration',
          include: ['test/**/*.test.ts'],
          exclude: [...unitTests, ...platformIntegrationTests],
          ...harnessTestConfig,
        },
      },
    ],
  },
});
