import type { Plugin } from '@workspace/runtime';
import { QueryClient } from '@tanstack/query-core';
import { protectedFetch } from '../auth/session.js';
import './contract.js';
import { createHostRequest } from './host-http.js';

export interface HostTransportOptions {
  fetchHost?: typeof fetch;
  prefix?: string;
  workspaceStorageKey?: string;
  draftHostScope?: string;
  hostLabel?: string;
  sessionUrl?: (id: string) => string;
}

export function createHostQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        staleTime: 0,
      },
    },
  });
}

export function createHostTransport({
  fetchHost = protectedFetch,
  prefix,
  workspaceStorageKey,
  draftHostScope,
  hostLabel,
  sessionUrl,
}: HostTransportOptions = {}): Plugin {
  return {
    id: 'host-transport',
    provides: ['hostTransport'],
    setup(context) {
      const lifetime = new AbortController();
      const queryClient = createHostQueryClient();
      context.onDispose(() => {
        lifetime.abort();
        queryClient.clear();
      });
      context.provide('hostTransport', {
        signal: lifetime.signal,
        fetchHost,
        request: createHostRequest(lifetime.signal, fetchHost),
        queryClient,
        prefix,
        workspaceStorageKey,
        draftHostScope,
        hostLabel,
        sessionUrl,
      });
    },
  };
}
