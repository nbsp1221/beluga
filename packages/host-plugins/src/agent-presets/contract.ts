import type { AgentCapabilityMetadata } from '@workspace/protocol/host';
import type { AgentCapability } from '../agent-capabilities/host.js';

export interface AgentPresetsService {
  capabilitiesById: ReadonlyMap<string, AgentCapability>;
  capabilityMetadata: readonly AgentCapabilityMetadata[];
}

declare module '@workspace/runtime' {
  interface Services {
    hostAgentPresets: AgentPresetsService;
  }
}
