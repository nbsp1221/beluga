import { QueryClient, isCancelledError } from '@tanstack/query-core';
import { MCP_SERVERS_PATH, mcpServersResponseSchema } from '@workspace/protocol/host';
import type { HostRequest } from '../../../transport/host-http.js';
import type { McpServersClient, McpServersSnapshot } from '../contract.js';

const queryKey = ['mcp-servers'] as const;
const emptySnapshot: McpServersSnapshot = {};

export function createConnectedMcpServers(
  request: HostRequest,
  queryClient: QueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  }),
): McpServersClient {
  queryClient.setQueryDefaults(queryKey, { gcTime: Infinity });

  const getSnapshot = () => queryClient.getQueryData<McpServersSnapshot>(queryKey) ?? emptySnapshot;

  const subscribe = (listener: () => void) => {
    let previous = getSnapshot();
    return queryClient.getQueryCache().subscribe(() => {
      const next = getSnapshot();
      if (next !== previous) {
        previous = next;
        listener();
      }
    });
  };

  const apply = async (response: Promise<unknown>) => {
    const parsed = mcpServersResponseSchema.parse(await response);
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData<McpServersSnapshot>(queryKey, { servers: parsed.servers });
    return parsed;
  };

  return {
    getSnapshot,
    subscribe,
    async refresh() {
      try {
        await queryClient.fetchQuery({
          queryKey,
          staleTime: 0,
          queryFn: async () => {
            const parsed = mcpServersResponseSchema.parse(await request(MCP_SERVERS_PATH));
            return { servers: parsed.servers } satisfies McpServersSnapshot;
          },
        });
      } catch (error) {
        if (!isCancelledError(error)) {
          throw error;
        }
      }
    },
    createServer(input) {
      return apply(request(MCP_SERVERS_PATH, input));
    },
    updateServer(name, input) {
      return apply(request(`${MCP_SERVERS_PATH}/${encodeURIComponent(name)}`, input, 'PUT'));
    },
    toggleServer(name, enabled) {
      return apply(
        request(`${MCP_SERVERS_PATH}/${encodeURIComponent(name)}`, { enabled }, 'PATCH'),
      );
    },
    reconnectServer(name) {
      return apply(
        request(`${MCP_SERVERS_PATH}/${encodeURIComponent(name)}/reconnect`, undefined, 'POST'),
      );
    },
    deleteServer(name) {
      return apply(request(`${MCP_SERVERS_PATH}/${encodeURIComponent(name)}`, undefined, 'DELETE'));
    },
  };
}
