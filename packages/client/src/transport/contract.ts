import type { HostRequest } from './host-http.js';

export interface HostTransport {
  signal: AbortSignal;
  fetchHost: typeof fetch;
  request: HostRequest;
  prefix?: string;
  workspaceStorageKey?: string;
  hostLabel?: string;
}

declare module '@workspace/runtime' {
  interface Services {
    hostTransport: HostTransport;
  }
}
