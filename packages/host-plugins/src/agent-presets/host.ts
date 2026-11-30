import type { Plugin } from '@workspace/runtime';
import { AGENT_PRESETS_PATH, agentPresetInputSchema } from '@workspace/protocol/host';
import { Hono } from 'hono';
import type { AgentCapability, CapabilityService } from '../agent-capabilities/host.js';
import '../http/contract.js';
import '../workspace/services.js';
import './contract.js';
import { mountAgentPresets, validPresetCapabilities } from './http.js';

export function createAgentPresetsHost(
  capabilityServices: readonly CapabilityService[] = [],
  initialAgentPreset?: unknown,
): Plugin {
  return {
    id: 'agent-presets',
    requires: ['apiRoutes', 'workspaceCatalog', ...capabilityServices],
    provides: ['hostAgentPresets'],
    setup(context) {
      const apiRoutes = context.get('apiRoutes');
      const catalog = context.get('workspaceCatalog');
      const capabilitiesById = indexCapabilities(
        capabilityServices.map((service) => context.get(service)),
      );
      const capabilityMetadata = [...capabilitiesById.values()].map(
        (capability) => capability.metadata,
      );

      if (initialAgentPreset !== undefined) {
        catalog.presets.initializeDefault(() => {
          const definition = agentPresetInputSchema.parse(initialAgentPreset);
          if (!validPresetCapabilities(definition.capabilities, capabilityMetadata)) {
            throw new Error(
              'The initial agent preset references invalid or unavailable capabilities.',
            );
          }
          return definition;
        });
      }

      const app = new Hono();
      mountAgentPresets(app, catalog.presets, capabilityMetadata);
      context.onDispose(
        apiRoutes.register({
          id: 'agent-presets',
          match: (pathname) =>
            pathname === AGENT_PRESETS_PATH || pathname.startsWith(`${AGENT_PRESETS_PATH}/`),
          fetch: app.fetch,
        }),
      );

      context.provide('hostAgentPresets', { capabilitiesById, capabilityMetadata });
    },
  };
}

function indexCapabilities(capabilities: readonly AgentCapability[]) {
  const byId = new Map<string, AgentCapability>();
  for (const capability of capabilities) {
    const { id } = capability.metadata;
    if (byId.has(id)) {
      throw new Error(`Duplicate agent capability: ${id}`);
    }
    byId.set(id, capability);
  }
  return byId;
}
