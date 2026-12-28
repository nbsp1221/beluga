import type { HttpService } from '@workspace/host-plugins/http';
import type { OpenModelProviders } from '@workspace/host-plugins/model-providers/contract';
import type { Plugin } from '@workspace/runtime';
import { fileReadCapability } from '@workspace/host-plugins/agent-capabilities/file/read';
import { fileSearchCapability } from '@workspace/host-plugins/agent-capabilities/file/search';
import { fileWriteCapability } from '@workspace/host-plugins/agent-capabilities/file/write';
import { shellExecCapability } from '@workspace/host-plugins/agent-capabilities/shell';
import { webFetchCapability } from '@workspace/host-plugins/agent-capabilities/web/fetch';
import { webSearchCapability } from '@workspace/host-plugins/agent-capabilities/web/search';
import { agentInstructionsCapability } from '@workspace/host-plugins/agent-instructions/host';
import { createAgentPresetsHost } from '@workspace/host-plugins/agent-presets/host';
import { agentSkillsCapability } from '@workspace/host-plugins/agent-skills/host';
import { connectionHost } from '@workspace/host-plugins/connection/host';
import { createHarnessHost } from '@workspace/host-plugins/harness/host';
import { authenticatedHttpHost, httpHost } from '@workspace/host-plugins/http/host';
import { mcpToolsCapability } from '@workspace/host-plugins/mcp/capability';
import { createMcpHost } from '@workspace/host-plugins/mcp/host';
import { createModelProvidersHost } from '@workspace/host-plugins/model-providers/host';
import { createTrajectoryHost } from '@workspace/host-plugins/trajectory/host';
import { createWebHost } from '@workspace/host-plugins/web/host';
import { createExaWebSearchHost } from '@workspace/host-plugins/web/providers/exa';
import { createHttpWebFetchHost } from '@workspace/host-plugins/web/providers/http';
import { workspaceFileAccessPolicy } from '@workspace/host-plugins/workspace/file-mutations/host';
import { createWorkspaceHost, workspaceCatalogPath } from '@workspace/host-plugins/workspace/host';
import initialAgentPreset from './initial-agent-preset.json' with { type: 'json' };

const toolCapabilities = [
  fileReadCapability,
  fileSearchCapability,
  fileWriteCapability,
  shellExecCapability,
  webSearchCapability,
  webFetchCapability,
  mcpToolsCapability,
];

export interface HostHarnessOptions {
  origin: string;
  openProviders: OpenModelProviders;
  databasePath: string;
  instructionsDirectory: string;
}

export interface HostOptions {
  auth?: Plugin;
  harness?: HostHarnessOptions;
  web?: HttpService;
}

export function hostPlugins(options: HostOptions): Plugin[] {
  const plugins: Plugin[] = [httpHost, connectionHost];
  if (options.auth) {
    plugins.push(options.auth, authenticatedHttpHost);
  }
  if (options.harness) {
    const agentCapabilities = [
      ...toolCapabilities,
      agentInstructionsCapability(options.harness.instructionsDirectory),
      agentSkillsCapability(options.harness.instructionsDirectory),
    ];
    plugins.push(
      createWorkspaceHost(workspaceCatalogPath(options.harness.databasePath)),
      workspaceFileAccessPolicy,
      createTrajectoryHost(`${options.harness.databasePath}.trajectory`),
      createModelProvidersHost(options.harness.openProviders),
      createMcpHost(
        workspaceCatalogPath(options.harness.databasePath),
        options.harness.instructionsDirectory,
      ),
      createWebHost(),
      createExaWebSearchHost(),
      createHttpWebFetchHost(),
      ...agentCapabilities.map(({ plugin }) => plugin),
      createAgentPresetsHost(
        agentCapabilities.map(({ service }) => service),
        initialAgentPreset,
      ),
      createHarnessHost({
        origin: options.harness.origin,
        databasePath: options.harness.databasePath,
      }),
    );
  }

  return plugins;
}
