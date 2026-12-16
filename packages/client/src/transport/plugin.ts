import type { Plugin } from '@workspace/runtime';
import { protectedFetch } from '../auth/session.js';
import './contract.js';
import { createHostRequest } from './host-http.js';

export interface HostTransportOptions {
  fetchHost?: typeof fetch;
  prefix?: string;
  workspaceStorageKey?: string;
  hostLabel?: string;
}

export function createHostTransport({
  fetchHost = protectedFetch,
  prefix,
  workspaceStorageKey,
  hostLabel,
}: HostTransportOptions = {}): Plugin {
  return {
    id: 'host-transport',
    provides: ['hostTransport'],
    setup(context) {
      const lifetime = new AbortController();
      context.onDispose(() => lifetime.abort());
      context.provide('hostTransport', {
        signal: lifetime.signal,
        fetchHost,
        request: createHostRequest(lifetime.signal, fetchHost),
        prefix,
        workspaceStorageKey,
        hostLabel,
      });
    },
  };
}
