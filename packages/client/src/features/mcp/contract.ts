import type {
  McpServerCreateInput,
  McpServerSummary,
  McpServerUpdateInput,
  McpServersResponse,
} from '@workspace/protocol/host';

export interface McpServersSnapshot {
  servers?: readonly McpServerSummary[];
}

export interface McpServersClient {
  getSnapshot(this: void): McpServersSnapshot;
  subscribe(this: void, listener: () => void): () => void;
  refresh(): Promise<void>;
  createServer(input: McpServerCreateInput): Promise<McpServersResponse>;
  updateServer(name: string, input: McpServerUpdateInput): Promise<McpServersResponse>;
  toggleServer(name: string, enabled: boolean): Promise<McpServersResponse>;
  reconnectServer(name: string): Promise<McpServersResponse>;
  deleteServer(name: string): Promise<McpServersResponse>;
}

declare module '@workspace/runtime' {
  interface Services {
    mcpServers: McpServersClient;
  }
}
