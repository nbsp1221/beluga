import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config.ts';

const windowsCi = Boolean(process.env.CI) && process.platform === 'win32';

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      environmentOptions: { jsdom: { url: 'http://localhost/' } },
      include: ['src/**/*.test.{ts,tsx}'],
      setupFiles: ['./src/test/setup.ts'],
      testTimeout: windowsCi ? 30_000 : 15_000,
      maxWorkers: windowsCi ? 1 : undefined,
    },
  }),
);
