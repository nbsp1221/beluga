import type { Plugin } from '@workspace/runtime';
import { AGENT_PRESETS_PATH, agentPresetsSchema } from '@workspace/protocol/host';
import { createConnectedAgentPresets } from '../features/agent-presets/data/connected.js';
import {
  createConnectedConversation,
  loadConversationCatalog,
} from '../features/conversation/data/connected.js';
import { createConnectedMcpServers } from '../features/mcp/data/connected.js';
import { createConnectedModelProviders } from '../features/model-providers/data/connected.js';
import { createConnectedWorkspaces } from '../features/workspaces/data/connected.js';
import '../transport/contract.js';
import { type HostTransportOptions, createHostTransport } from '../transport/plugin.js';

export function createConnectedData(): Plugin {
  return {
    id: 'connected-data',
    requires: ['hostTransport'],
    provides: ['conversation', 'workspaces', 'agentPresets', 'modelProviders', 'mcpServers'],
    async setup(context) {
      const {
        signal,
        fetchHost,
        request,
        queryClient,
        prefix,
        workspaceStorageKey,
        draftHostScope,
        sessionUrl,
      } = context.get('hostTransport');

      const [catalog, presets] = await Promise.all([
        loadConversationCatalog(request),
        request(AGENT_PRESETS_PATH).then((value) => agentPresetsSchema.parse(value)),
      ]);

      const workspaces = createConnectedWorkspaces(request, catalog.workspaces);
      const agentPresets = createConnectedAgentPresets(request, presets, queryClient);
      const modelProviders = createConnectedModelProviders(
        request,
        {
          models: catalog.models,
          defaultModel: catalog.defaultModel,
        },
        queryClient,
      );
      const mcpServers = createConnectedMcpServers(request, queryClient);

      context.provide('workspaces', workspaces);
      context.provide('agentPresets', agentPresets);
      context.provide('modelProviders', modelProviders);
      context.provide('mcpServers', mcpServers);
      context.provide(
        'conversation',
        createConnectedConversation({
          signal,
          request,
          fetchHost,
          queryClient,
          prefix,
          workspaceStorageKey,
          draftHostScope,
          sessionUrl,
          sessions: catalog.sessions,
          defaultAccessMode: catalog.defaultAccessMode,
          workspaces,
          agentPresets,
          modelProviders,
        }),
      );
    },
  };
}

export function createConnectedPlugins(options: HostTransportOptions = {}): Plugin[] {
  return [createHostTransport(options), createConnectedData()];
}
