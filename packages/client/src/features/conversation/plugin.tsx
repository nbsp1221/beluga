import type { Plugin } from '@workspace/runtime';
import { FolderGit2, MessageCircle } from 'lucide-react';
import { CommandPalette } from './shell/command-palette.js';
import { Conversation } from './shell/conversation.js';
import {
  BusySendSettingField,
  DefaultPermissionSettingField,
} from './shell/general-settings-slots.js';
import { ConversationSidebar } from './shell/sidebar.js';
import { createConversationViews } from './view-registry.js';
import { WorkspaceSettings } from './workspace-settings.js';
import '../../transport/contract.js';
import '../../workbench/contract.js';

export function createConversationPlugin(connected: boolean): Plugin {
  return {
    id: 'conversation',
    requires: [
      'views',
      'destinations',
      'conversation',
      'workspaces',
      ...(connected ? (['agentPresets', 'modelProviders', 'hostTransport'] as const) : []),
    ],
    provides: ['conversationViews'],
    setup(context) {
      const viewsRegistry = context.get('views');
      const client = context.get('conversation');
      const workspaces = context.get('workspaces');
      const agentPresets = connected ? context.get('agentPresets') : undefined;
      const modelProviders = connected ? context.get('modelProviders') : undefined;
      const hostLabel = connected ? context.get('hostTransport').hostLabel : undefined;
      const destinations = context.get('destinations');
      const views = createConversationViews();
      context.provide('conversationViews', views);
      context.onDispose(
        viewsRegistry.register('workbench-overlay', () => (
          <CommandPalette client={client} workspaceClient={workspaces} />
        )),
      );
      context.onDispose(viewsRegistry.register('settings-general-busy-send', BusySendSettingField));
      if (connected) {
        context.onDispose(
          viewsRegistry.register('settings-general-default-permission', () => (
            <DefaultPermissionSettingField client={client} hostLabel={hostLabel} />
          )),
        );
        context.onDispose(
          destinations.registerSetting({
            id: 'workspaces',
            label: 'Workspaces',
            icon: FolderGit2,
            description: 'Defaults for starting chats in local Git projects.',
            order: 1,
            component: WorkspaceSettings,
          }),
        );
      }
      context.onDispose(
        destinations.register({
          id: 'chats',
          label: 'Chats',
          icon: MessageCircle,
          path: '/chat',
          order: 0,
          component: () => (
            <Conversation
              client={client}
              views={views}
              workspaceClient={workspaces}
              agentPresets={agentPresets}
              modelProviders={modelProviders}
              hostLabel={hostLabel}
            />
          ),
          sidebar: {
            component: () => (
              <ConversationSidebar
                client={client}
                workspaceClient={workspaces}
                views={viewsRegistry}
              />
            ),
            description: 'Workspaces and sessions',
          },
        }),
      );
    },
  };
}
