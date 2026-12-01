import { describe, expect, test } from 'vitest';
import { findBoundaryViolations, findServiceCollisions } from '../scripts/check-boundaries.mjs';

describe('workspace import boundaries', () => {
  test.each([
    ['apps/desktop/src/App.tsx', "import '../host/desktop.js';", 'Browser code'],
    ['apps/desktop/src/App.tsx', "import '@hono/node-server';", 'Browser code'],
    ['apps/desktop/host/desktop.ts', "import '../src/App.js';", 'Host modules'],
    [
      'apps/web/src/example.ts',
      "import '../../../packages/client/src/features/trajectory/view.js';",
      'public entry point',
    ],
    [
      'apps/web/src/example.ts',
      "import 'C:/repo/packages/client/src/features/trajectory/view.js';",
      'workspace entry point',
    ],
    [
      'packages/protocol/src/example.ts',
      "export { readFile } from 'node:fs/promises';",
      'wire protocol',
    ],
    [
      'packages/host-server/src/example.ts',
      "const view = import('@workspace/runtime/react');",
      'Host modules',
    ],
    [
      'packages/host-server/src/example.ts',
      'const view = import(`@workspace/runtime/react`);',
      'Host modules',
    ],
    [
      'packages/host-server/src/example.ts',
      "type View = typeof import('@workspace/runtime/react');",
      'Host modules',
    ],
    [
      'packages/client/src/features/chat/example.ts',
      "const load = import('@workspace/client/bootstrap/connected');",
      'product assembly',
    ],
    [
      'packages/client/src/features/trajectory/example.ts',
      "import '../../transport/plugin.js';",
      'product assembly',
    ],
    [
      'packages/client/src/features/trajectory/example.ts',
      "import '../../transport/plugin';",
      'product assembly',
    ],
    [
      'packages/client/src/features/trajectory/example.ts',
      "import '../../transport/plugin/index';",
      'product assembly',
    ],
    [
      'packages/client/src/features/chat/example.ts',
      "export * from '../trajectory/view.js';",
      'browser feature’s contract',
    ],
    [
      'packages/host-plugins/src/harness/example.ts',
      "import '../trajectory/store.js';",
      'Host plugin’s contract or services entry point',
    ],
    [
      'packages/host-plugins/src/harness/example.ts',
      "import '../model-providers/http.js';",
      'Host plugin’s contract or services entry point',
    ],
    [
      'packages/host-plugins/src/harness/host.ts',
      "import '@workspace/host-plugins/model-providers/host';",
      'Host plugin’s contract or services entry point',
    ],
    [
      'packages/host-plugins/src/trajectory/example.ts',
      "import '../workspace/catalog.js';",
      'Host plugin’s contract or services entry point',
    ],
    [
      'packages/host-plugins/src/files/host.ts',
      "import '../harness/host.js';",
      'Host plugin’s contract or services entry point',
    ],
    [
      'apps/web/src/example.ts',
      "import '@workspace/client/src/bootstrap/connected.js';",
      'exported workspace entry point',
    ],
    [
      'packages/client/src/features/chat/example.ts',
      "import '@workspace/host-plugins/http';",
      'Declare the workspace dependency',
    ],
    [
      'packages/host-plugins/src/filesystem/grep.ts',
      "import { createGrepTool } from '@earendil-works/pi-coding-agent';",
      'Tool contracts and Host policy',
    ],
    [
      'packages/host-plugins/src/process/shell.ts',
      "export { runShell } from '../pi/shell.js';",
      'Tool contracts and Host policy',
    ],
    [
      'packages/host-plugins/src/workspace/file-mutations/operations.ts',
      "import { defineTool } from '@flue/runtime';",
      'Tool contracts and Host policy',
    ],
    [
      'packages/host-plugins/src/pi/write.ts',
      "import { workspaceMutationOperations } from '../workspace/file-mutations/operations.js';",
      'Pi adapters must consume operation contracts',
    ],
    [
      'packages/host-plugins/src/pi/grep.ts',
      "import { defineTool } from '@flue/runtime';",
      'Pi adapters must consume operation contracts',
    ],
    [
      'packages/host-plugins/src/agent-capabilities/file/search/host.ts',
      "import { createGrepTool } from '@earendil-works/pi-coding-agent';",
      'Agent registration must use the Pi adapter',
    ],
  ])('rejects %s containing %s', (source, contents, reason) => {
    expect(findBoundaryViolations(source, contents)).toEqual([expect.stringContaining(reason)]);
  });

  test.each([
    ['apps/desktop/host/desktop.ts', "import '@hono/node-server';"],
    ['apps/web/src/product.ts', "const boot = import('@workspace/client/bootstrap/connected');"],
    ['apps/web/vite.config.ts', "import { resolve } from 'node:path';"],
    ['apps/web/src/main.tsx', "import '@workspace/ui/components/button';"],
    [
      'packages/client/src/features/chat/plugin.tsx',
      "import type { Session } from '../conversation/contract.js';",
    ],
    ['packages/host-plugins/src/harness/host.ts', "import '../trajectory/contract.js';"],
    ['packages/host-plugins/src/harness/host.ts', "import '../model-providers/contract.js';"],
    [
      'packages/host-plugins/src/harness/host.ts',
      "import '@workspace/host-plugins/model-providers/contract';",
    ],
    ['packages/host-plugins/src/harness/host.ts', "import '@workspace/host-plugins/http';"],
    ['packages/host-plugins/src/agent-presets/host.ts', "import '../workspace/services.js';"],
    [
      'packages/client/src/features/chat/plugin.tsx',
      "import type { Session } from '../conversation/contract';",
    ],
    ['packages/client/src/features/trajectory/plugin.tsx', "import '../../transport/contract.js';"],
    ['packages/host-plugins/src/pi/grep.ts', "import type { Grep } from '../filesystem/grep.js';"],
    [
      'packages/host-plugins/src/agent-capabilities/file/search/host.ts',
      "import { createPiGrep } from '../../../pi/grep.js';",
    ],
    [
      'packages/host-plugins/src/agent-capabilities/file/search/host.ts',
      "import { workspaceToolAccess } from '../../../workspace/tool-access.js';",
    ],
    ['packages/host-plugins/src/filesystem/grep.test.ts', "import { grep } from '../pi/grep.js';"],
    [
      'packages/ui/eslint.config.mjs',
      "import { reactConfig } from '@workspace/tooling-config/eslint';",
    ],
  ])('allows %s containing %s', (source, contents) => {
    expect(findBoundaryViolations(source, contents)).toEqual([]);
  });

  test('rejects duplicate @workspace/runtime Services keys across Host and Client', () => {
    expect(
      findServiceCollisions([
        {
          source: 'packages/client/src/features/agent-presets/contract.ts',
          contents:
            "declare module '@workspace/runtime' { interface Services { agentPresets: A; } }",
        },
        {
          source: 'packages/host-plugins/src/agent-presets/contract.ts',
          contents:
            "declare module '@workspace/runtime' { interface Services { agentPresets: B; } }",
        },
      ]),
    ).toEqual([
      expect.stringContaining('Duplicate @workspace/runtime Services key "agentPresets"'),
    ]);

    expect(
      findServiceCollisions([
        {
          source: 'packages/client/src/features/agent-presets/contract.ts',
          contents:
            "declare module '@workspace/runtime' { interface Services { agentPresets: A; } }",
        },
        {
          source: 'packages/host-plugins/src/agent-presets/contract.ts',
          contents:
            "const presetService = 'agentPresets'; declare module '@workspace/runtime' { interface Services { [presetService]: B; } }",
        },
      ]),
    ).toEqual([
      expect.stringContaining('Duplicate @workspace/runtime Services key "agentPresets"'),
    ]);

    expect(
      findServiceCollisions([
        {
          source: 'packages/host-plugins/src/agent-presets/contract.ts',
          contents:
            "import { key } from './keys.js'; declare module '@workspace/runtime' { interface Services { [key]: B; } }",
        },
      ]),
    ).toEqual([expect.stringContaining('Use a string literal key in @workspace/runtime Services')]);

    expect(
      findServiceCollisions([
        {
          source: 'packages/client/src/features/agent-presets/contract.ts',
          contents:
            "declare module '@workspace/runtime' { interface Services { agentPresets: A; } }",
        },
        {
          source: 'packages/host-plugins/src/agent-presets/contract.ts',
          contents:
            "declare module '@workspace/runtime' { interface Services { hostAgentPresets: B; } }",
        },
      ]),
    ).toEqual([]);
  });
});
