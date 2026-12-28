import type { McpServerCreate, McpServerSummary, McpServerUpdate } from '@workspace/protocol/host';
import type { AgentCapability } from '../agent-capabilities/host.js';

export interface McpBoundTool {
  readonly serverName: string;
  readonly generation: number;
  readonly rawName: string;
  readonly publicName: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export class McpValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'McpValidationError';
  }
}

export class McpConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpConflictError';
  }
}

export class McpNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpNotFoundError';
  }
}

export interface McpService {
  list(): McpServerSummary[];
  create(input: McpServerCreate): Promise<McpServerSummary>;
  update(name: string, input: McpServerUpdate): Promise<McpServerSummary>;
  setEnabled(name: string, enabled: boolean): Promise<McpServerSummary>;
  reconnect(name: string): Promise<McpServerSummary>;
  remove(name: string): Promise<boolean>;
  snapshotTools(): readonly McpBoundTool[];
  callTool(
    tool: Pick<McpBoundTool, 'serverName' | 'generation' | 'publicName'>,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string>;
  close(): Promise<void>;
}

declare module '@workspace/runtime' {
  interface Services {
    mcp: McpService;
    mcpTools: AgentCapability;
  }
}
