import type { Plugin } from '@workspace/runtime';
import './contract.js';
import {
  WebError,
  type WebSearchProvider,
  type WebSearchProviderInfo,
  type WebSearchRequest,
  type WebSearchResult,
} from './contract.js';

export interface WebHostOptions {
  searchProvider?: string;
}

interface RegisteredSearchProvider {
  readonly provider: WebSearchProvider;
}

function capSearchResult(result: WebSearchResult, maxResults?: number): WebSearchResult {
  if (maxResults === undefined || result.sources.length <= maxResults) {
    return result;
  }
  return {
    sources: result.sources.slice(0, maxResults),
    truncated: true,
  };
}

function isUsable(provider: WebSearchProvider) {
  return provider.available ? provider.available() : true;
}

export function createWebHost(options: WebHostOptions = {}): Plugin {
  return {
    id: 'web',
    requires: [],
    provides: ['web'],
    setup(context) {
      const providers = new Map<string, RegisteredSearchProvider>();
      const configuredId = options.searchProvider?.trim() || undefined;

      function resolveProvider(): WebSearchProvider {
        if (configuredId) {
          const entry = providers.get(configuredId);
          if (!entry) {
            throw new WebError(
              'WEB_PROVIDER_CONFIGURED_MISSING',
              `Configured web search provider "${configuredId}" is not registered.`,
            );
          }
          if (!isUsable(entry.provider)) {
            throw new WebError(
              'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
              `Configured web search provider "${configuredId}" is unavailable.`,
            );
          }
          return entry.provider;
        }

        const usable = [...providers.values()].map(({ provider }) => provider).filter(isUsable);
        if (usable.length === 0) {
          throw new WebError(
            'WEB_PROVIDER_UNAVAILABLE',
            'No web search provider is currently available.',
          );
        }
        if (usable.length > 1) {
          const ids = usable.map(({ id }) => id).join(', ');
          throw new WebError(
            'WEB_PROVIDER_AMBIGUOUS',
            `Multiple web search providers are available (${ids}); select one explicitly.`,
          );
        }
        return usable[0];
      }

      context.onDispose(() => {
        providers.clear();
      });

      context.provide('web', {
        registerSearchProvider(provider) {
          if (providers.has(provider.id)) {
            throw new WebError(
              'WEB_DUPLICATE_PROVIDER',
              `Duplicate web search provider: ${provider.id}`,
            );
          }
          const entry: RegisteredSearchProvider = { provider };
          providers.set(provider.id, entry);
          let active = true;
          return () => {
            if (!active) {
              return;
            }
            active = false;
            if (providers.get(provider.id) === entry) {
              providers.delete(provider.id);
            }
          };
        },
        listSearchProviders(): readonly WebSearchProviderInfo[] {
          return [...providers.values()].map(({ provider: { id, title, description } }) => ({
            id,
            ...(title ? { title } : {}),
            ...(description ? { description } : {}),
          }));
        },
        async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
          if (signal?.aborted) {
            throw new WebError('WEB_ABORTED', 'Web search was aborted.');
          }
          if (
            request.maxResults !== undefined &&
            (!Number.isInteger(request.maxResults) || request.maxResults < 1)
          ) {
            throw new WebError('WEB_PROVIDER_ERROR', 'maxResults must be a positive integer.');
          }
          const provider = resolveProvider();
          const result = await provider.search(request, signal);
          return capSearchResult(result, request.maxResults);
        },
      });
    },
  };
}
