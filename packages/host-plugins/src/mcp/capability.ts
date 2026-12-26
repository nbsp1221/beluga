import { mcpToolsCapabilityId } from '@workspace/protocol/host';
import type { AgentCapability, AgentCapabilityPlugin } from '../agent-capabilities/host.js';
import { AgentToolRegistration } from '../agent-capabilities/tool.js';
import './contract.js';

const metadata = {
  id: mcpToolsCapabilityId,
  name: 'MCP tools',
  description: 'Call tools exposed by enabled MCP servers in a Full access conversation.',
  access: 'shell',
} satisfies AgentCapability['metadata'];

function parseToolArgs(input: unknown): Record<string, unknown> | undefined {
  if (input === undefined || input === null) {
    return {};
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    return Object.fromEntries(Object.entries(input));
  }
  return undefined;
}

export const mcpToolsCapability: AgentCapabilityPlugin = {
  service: 'mcpTools',
  plugin: {
    id: 'mcp-tools',
    requires: ['mcp'],
    provides: ['mcpTools'],
    setup(context) {
      const mcp = context.get('mcp');

      context.provide('mcpTools', {
        metadata,
        createTools({ checkPermission }) {
          return mcp.snapshotTools().map((tool) =>
            AgentToolRegistration.create(tool.publicName, {
              description: tool.description,
              schema: tool.inputSchema,
              parse: parseToolArgs,
              execute(args, signal) {
                checkPermission();
                return mcp.callTool(tool.serverName, tool.publicName, args, signal);
              },
            }),
          );
        },
      });
    },
  },
};
