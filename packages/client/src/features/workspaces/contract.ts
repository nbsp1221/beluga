import '@workspace/runtime';
import type { WorkspaceFolders } from '@workspace/protocol/host';
import type { ReadStore } from '../../state/store.js';

export interface Workspace {
  id: string;
  name: string;
  path?: string;
}

export interface WorkspaceClient extends ReadStore<readonly Workspace[]> {
  addWorkspace(this: void, nameOrPath: string): string | Promise<string>;
  removeWorkspace?(this: void, id: string): Promise<void>;
  restoreWorkspace?(this: void, id: string): void;
  browseWorkspaceFolders?(
    this: void,
    path: string | undefined,
    signal: AbortSignal,
  ): Promise<WorkspaceFolders>;
}

export interface ConnectedWorkspaceClient extends WorkspaceClient {
  merge(this: void, workspaces: readonly Workspace[]): void;
  replace(this: void, workspaces: readonly Workspace[]): void;
}

declare module '@workspace/runtime' {
  interface Services {
    workspaces: WorkspaceClient;
  }
}
