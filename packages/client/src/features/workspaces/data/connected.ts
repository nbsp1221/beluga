import {
  WORKSPACES_PATH,
  WORKSPACE_FOLDERS_PATH,
  workspaceFoldersSchema,
  workspaceSchema,
} from '@workspace/protocol/host';
import type { HostRequest } from '../../../transport/host-http.js';
import type { ConnectedWorkspaceClient, Workspace } from '../contract.js';
import { createStore } from '../../../state/store.js';

export function createConnectedWorkspaces(
  request: HostRequest,
  initial: readonly Workspace[],
): ConnectedWorkspaceClient {
  const store = createStore(initial);

  function merge(workspaces: readonly Workspace[]) {
    const current = store.getSnapshot();
    const known = new Set(current.map(({ id }) => id));
    const added = workspaces.filter(({ id }) => !known.has(id));
    if (added.length) {
      store.publish([...current, ...added]);
    }
  }

  function replace(workspaces: readonly Workspace[]) {
    const current = store.getSnapshot();
    const same =
      current.length === workspaces.length &&
      current.every(
        (item, index) =>
          item.id === workspaces[index]?.id &&
          item.name === workspaces[index]?.name &&
          item.path === workspaces[index]?.path,
      );
    if (!same) {
      store.publish([...workspaces]);
    }
  }

  return {
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    merge,
    replace,
    async addWorkspace(path) {
      const workspace = workspaceSchema.parse(await request(WORKSPACES_PATH, { path }));
      merge([workspace]);
      return workspace.id;
    },
    async removeWorkspace(id) {
      await request(`${WORKSPACES_PATH}/${encodeURIComponent(id)}`, undefined, 'DELETE');
      store.publish(store.getSnapshot().filter((workspace) => workspace.id !== id));
    },
    async browseWorkspaceFolders(path, signal) {
      return workspaceFoldersSchema.parse(
        await request(
          path === undefined
            ? WORKSPACE_FOLDERS_PATH
            : `${WORKSPACE_FOLDERS_PATH}?${new URLSearchParams({ path })}`,
          undefined,
          'GET',
          signal,
        ),
      );
    },
  };
}
