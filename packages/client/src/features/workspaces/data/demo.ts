import { v4 as uuid } from 'uuid';
import type { Workspace, WorkspaceClient } from '../contract.js';
import { createStore } from '../../../state/store.js';

export function createDemoWorkspaces(): WorkspaceClient {
  const store = createStore<readonly Workspace[]>([{ id: 'example', name: 'Example project' }]);
  const removed = new Map<string, Workspace>();

  return {
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    addWorkspace(name) {
      const label = name.trim();
      if (!label) {
        throw new Error('Enter a workspace name.');
      }
      const workspaces = store.getSnapshot();
      if (workspaces.some((item) => item.name.toLowerCase() === label.toLowerCase())) {
        throw new Error('A workspace with this name exists. Choose another name.');
      }
      const previous = [...removed.values()].find(
        (item) => item.name.toLowerCase() === label.toLowerCase(),
      );
      if (previous) {
        removed.delete(previous.id);
        store.publish([...workspaces, previous]);
        return previous.id;
      }
      const id = uuid();
      store.publish([...workspaces, { id, name: label }]);
      return id;
    },
    removeWorkspace(id) {
      const current = store.getSnapshot();
      const target = current.find((workspace) => workspace.id === id);
      if (target) {
        removed.set(target.id, target);
      }
      store.publish(current.filter((workspace) => workspace.id !== id));
      return Promise.resolve();
    },
    restoreWorkspace(id) {
      const target = removed.get(id);
      if (!target) {
        return;
      }
      removed.delete(id);
      const current = store.getSnapshot();
      if (!current.some((workspace) => workspace.id === id)) {
        store.publish([...current, target]);
      }
    },
  };
}
