import type { QueryClient } from '@tanstack/query-core';
import type { HostRequest } from './host-http.js';

export interface HostTransport {
  signal: AbortSignal;
  fetchHost: typeof fetch;
  request: HostRequest;
  queryClient: QueryClient;
  prefix?: string;
  workspaceStorageKey?: string;
  draftHostScope?: string;
  hostLabel?: string;
  sessionUrl?: (id: string) => string;
}

declare module '@workspace/runtime' {
  interface Services {
    hostTransport: HostTransport;
  }
}
