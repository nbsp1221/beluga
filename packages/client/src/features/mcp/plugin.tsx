import type { Plugin } from '@workspace/runtime';
import { Plug } from 'lucide-react';
import '../../workbench/contract.js';
import './contract.js';
import { McpSettings } from './settings.js';

export const mcpClient: Plugin = {
  id: 'mcp',
  requires: ['destinations', 'mcpServers'],
  setup(context) {
    const client = context.get('mcpServers');
    context.onDispose(
      context.get('destinations').registerSetting({
        id: 'mcp',
        label: 'MCP',
        icon: Plug,
        description:
          'Connect local stdio or remote Streamable HTTP MCP servers. Enabled servers expose tools to presets with MCP tools in Full access conversations.',
        component: () => <McpSettings client={client} />,
      }),
    );
  },
};
