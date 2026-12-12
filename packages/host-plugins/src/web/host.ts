import type { Plugin } from '@workspace/runtime';
import './contract.js';
import {
  WebError,
  type WebFetchProvider,
  type WebFetchProviderInfo,
  type WebFetchRequest,
  type WebFetchResult,
  type WebSearchProvider,
  type WebSearchProviderInfo,
  type WebSearchRequest,
  type WebSearchResult,
} from './contract.js';

export interface WebHostOptions {
  searchProvider?: string;
  fetchProvider?: string;
}

interface ProviderBase {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  available?(this: void): boolean;
}

interface RegisteredProvider<T> {
  readonly provider: T;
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

function sliceSafely(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  let end = maxChars;
  if (end > 0) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

const MAX_METADATA_TITLE_CHARS = 300;
const MAX_METADATA_AUTHOR_CHARS = 150;
const MAX_METADATA_PUBLISHED_CHARS = 100;

function capOptionalMetadata(value: string | undefined, maxChars: number): string | undefined {
  if (!value || value.length <= maxChars) {
    return value;
  }
  return `${sliceSafely(value, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function capFetchResult(result: WebFetchResult, maxChars?: number): WebFetchResult {
  const title = capOptionalMetadata(result.title, MAX_METADATA_TITLE_CHARS);
  const author = capOptionalMetadata(result.author, MAX_METADATA_AUTHOR_CHARS);
  const publishedAt = capOptionalMetadata(result.publishedAt, MAX_METADATA_PUBLISHED_CHARS);
  const contentTruncated = maxChars !== undefined && result.content.length > maxChars;
  return {
    ...result,
    ...(title !== undefined ? { title } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(contentTruncated
      ? { content: sliceSafely(result.content, maxChars), truncated: true }
      : {}),
  };
}

function isUsable(provider: ProviderBase) {
  return provider.available ? provider.available() : true;
}

function createProviderRegistry<T extends ProviderBase>(
  kind: 'search' | 'fetch',
  configuredId?: string,
) {
  const providers = new Map<string, RegisteredProvider<T>>();
  const label = `web ${kind} provider`;

  return {
    register(provider: T): () => void {
      if (providers.has(provider.id)) {
        throw new WebError('WEB_DUPLICATE_PROVIDER', `Duplicate ${label}: ${provider.id}`);
      }
      const entry: RegisteredProvider<T> = { provider };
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
    list(): readonly {
      readonly id: string;
      readonly title?: string;
      readonly description?: string;
    }[] {
      return [...providers.values()].map(({ provider: { id, title, description } }) => ({
        id,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
      }));
    },
    resolve(): T {
      if (configuredId) {
        const entry = providers.get(configuredId);
        if (!entry) {
          throw new WebError(
            'WEB_PROVIDER_CONFIGURED_MISSING',
            `Configured ${label} "${configuredId}" is not registered.`,
          );
        }
        if (!isUsable(entry.provider)) {
          throw new WebError(
            'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
            `Configured ${label} "${configuredId}" is unavailable.`,
          );
        }
        return entry.provider;
      }

      const usable = [...providers.values()].map(({ provider }) => provider).filter(isUsable);
      if (usable.length === 0) {
        throw new WebError('WEB_PROVIDER_UNAVAILABLE', `No ${label} is currently available.`);
      }
      if (usable.length > 1) {
        const ids = usable.map(({ id }) => id).join(', ');
        throw new WebError(
          'WEB_PROVIDER_AMBIGUOUS',
          `Multiple ${label}s are available (${ids}); select one explicitly.`,
        );
      }
      return usable[0];
    },
    clear() {
      providers.clear();
    },
  };
}

export function createWebHost(options: WebHostOptions = {}): Plugin {
  return {
    id: 'web',
    requires: [],
    provides: ['web'],
    setup(context) {
      const searchRegistry = createProviderRegistry<WebSearchProvider>(
        'search',
        options.searchProvider?.trim() || undefined,
      );
      const fetchRegistry = createProviderRegistry<WebFetchProvider>(
        'fetch',
        options.fetchProvider?.trim() || undefined,
      );

      context.onDispose(() => {
        searchRegistry.clear();
        fetchRegistry.clear();
      });

      context.provide('web', {
        registerSearchProvider(provider) {
          return searchRegistry.register(provider);
        },
        listSearchProviders(): readonly WebSearchProviderInfo[] {
          return searchRegistry.list();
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
          const provider = searchRegistry.resolve();
          const result = await provider.search(request, signal);
          return capSearchResult(result, request.maxResults);
        },
        registerFetchProvider(provider) {
          return fetchRegistry.register(provider);
        },
        listFetchProviders(): readonly WebFetchProviderInfo[] {
          return fetchRegistry.list();
        },
        async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
          if (signal?.aborted) {
            throw new WebError('WEB_ABORTED', 'Web fetch was aborted.');
          }
          if (
            request.maxChars !== undefined &&
            (!Number.isInteger(request.maxChars) || request.maxChars < 1)
          ) {
            throw new WebError('WEB_PROVIDER_ERROR', 'maxChars must be a positive integer.');
          }
          const provider = fetchRegistry.resolve();
          const result = await provider.fetch(request, signal);
          return capFetchResult(result, request.maxChars);
        },
      });
    },
  };
}
