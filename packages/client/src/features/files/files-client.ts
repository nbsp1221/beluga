import {
  WORKSPACES_PATH,
  type WorkspaceChanges,
  type WorkspaceFileContent,
  type WorkspaceFileDiff,
  type WorkspaceFileListing,
  workspaceChangesSchema,
  workspaceFileContentSchema,
  workspaceFileDiffSchema,
  workspaceFileListingSchema,
} from '@workspace/protocol/host';
import type { HostRequest } from '../../transport/host-http.js';

export interface WorkspaceFilesClient {
  browseDirectory(
    workspaceId: string,
    dir: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileListing>;
  listFiles(
    workspaceId: string,
    query: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<WorkspaceFileListing>;
  listChanges(workspaceId: string, signal?: AbortSignal): Promise<WorkspaceChanges>;
  readDiff(workspaceId: string, path: string, signal?: AbortSignal): Promise<WorkspaceFileDiff>;
  readFile(workspaceId: string, path: string, signal?: AbortSignal): Promise<WorkspaceFileContent>;
}

export function createWorkspaceFilesClient(request: HostRequest): WorkspaceFilesClient {
  const base = (workspaceId: string, suffix: string) =>
    `${WORKSPACES_PATH}/${encodeURIComponent(workspaceId)}${suffix}`;

  return {
    async browseDirectory(workspaceId, dir, signal) {
      const params = new URLSearchParams({ dir });
      const data = await request(
        `${base(workspaceId, '/files')}?${params.toString()}`,
        undefined,
        'GET',
        signal,
      );
      return workspaceFileListingSchema.parse(data);
    },
    async listFiles(workspaceId, query, limit, signal) {
      const params = new URLSearchParams();
      if (query) {
        params.set('q', query);
      }
      params.set('limit', String(limit));
      const data = await request(
        `${base(workspaceId, '/files')}?${params.toString()}`,
        undefined,
        'GET',
        signal,
      );
      return workspaceFileListingSchema.parse(data);
    },
    async listChanges(workspaceId, signal) {
      const data = await request(base(workspaceId, '/changes'), undefined, 'GET', signal);
      return workspaceChangesSchema.parse(data);
    },
    async readDiff(workspaceId, path, signal) {
      const params = new URLSearchParams({ path });
      const data = await request(
        `${base(workspaceId, '/diff')}?${params.toString()}`,
        undefined,
        'GET',
        signal,
      );
      return workspaceFileDiffSchema.parse(data);
    },
    async readFile(workspaceId, path, signal) {
      const params = new URLSearchParams({ path });
      const data = await request(
        `${base(workspaceId, '/file')}?${params.toString()}`,
        undefined,
        'GET',
        signal,
      );
      return workspaceFileContentSchema.parse(data);
    },
  };
}
