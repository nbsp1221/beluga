import type { Plugin } from '@workspace/runtime';
import '../conversation/contract.js';
import '../workspaces/contract.js';
import '../../transport/contract.js';
import '../../workbench/contract.js';
import { createConnectedFilesPanel } from './connected-panel.js';
import { createWorkspaceFilesClient } from './files-client.js';
import { createFilesView } from './panel.js';

export function createFilesPlugin(connected: boolean): Plugin {
  return {
    id: 'files',
    requires: [
      'destinations',
      ...(connected ? (['conversation', 'workspaces', 'hostTransport'] as const) : []),
    ],
    setup(context) {
      const component = connected
        ? createConnectedFilesPanel({
            conversations: context.get('conversation'),
            workspaces: context.get('workspaces'),
            filesClient: createWorkspaceFilesClient(context.get('hostTransport').request),
          })
        : createFilesView();

      context.onDispose(
        context.get('destinations').registerPanel({
          id: 'files',
          label: 'Files',
          description: 'Workspace files and Git changes',
          component,
          unavailable: false,
        }),
      );
    },
  };
}
