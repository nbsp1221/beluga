import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('.', import.meta.url));
const piSetup = fileURLToPath(new URL('./test/fixtures/setup-pi.ts', import.meta.url));
const windowsCi = Boolean(process.env.CI) && process.platform === 'win32';

const unitTests = [
  'src/agent-capabilities/web/fetch/host.test.ts',
  'src/agent-capabilities/web/search/host.test.ts',
  'src/filesystem/read.test.ts',
  'src/harness/attachments.test.ts',
  'src/web/host.test.ts',
  'src/web/providers/exa/client.test.ts',
  'src/web/providers/http/client.test.ts',
  'src/web/providers/http/extract.test.ts',
  'src/web/providers/http/ssrf.test.ts',
  'test/auth.test.ts',
  'test/desktop-auth.test.ts',
  'test/http-routes.test.ts',
  'test/model-providers.test.ts',
  'test/workspace.test.ts',
];

const platformIntegrationTests = [
  'src/filesystem/edit.test.ts',
  'src/filesystem/glob.test.ts',
  'src/filesystem/grep.test.ts',
  'src/filesystem/write.test.ts',
  'src/process/shell.test.ts',
  'test/agent-instructions.test.ts',
  'test/agent-skills-roots.test.ts',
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
          include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
          exclude: [...unitTests, ...platformIntegrationTests],
          ...harnessTestConfig,
        },
      },
    ],
  },
});
