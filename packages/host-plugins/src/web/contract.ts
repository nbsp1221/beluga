export type WebErrorCode =
  | 'WEB_PROVIDER_CONFIGURED_MISSING'
  | 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE'
  | 'WEB_PROVIDER_UNAVAILABLE'
  | 'WEB_PROVIDER_AMBIGUOUS'
  | 'WEB_DUPLICATE_PROVIDER'
  | 'WEB_ABORTED'
  | 'WEB_TIMEOUT'
  | 'WEB_RATE_LIMITED'
  | 'WEB_PROVIDER_ERROR'
  | (string & {});

export class WebError extends Error {
  readonly code: WebErrorCode;

  constructor(code: WebErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WebError';
    this.code = code;
  }
}

export interface WebSearchRequest {
  readonly query: string;
  readonly maxResults?: number;
}

export interface WebSearchSource {
  readonly url: string;
  readonly title?: string;
  readonly snippet?: string;
  readonly publishedAt?: string;
}

export interface WebSearchResult {
  readonly sources: readonly WebSearchSource[];
  readonly truncated: boolean;
}

export interface WebSearchProviderInfo {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
}

export interface WebSearchProvider extends WebSearchProviderInfo {
  available?(this: void): boolean;
  search(this: void, request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>;
}

export interface WebService {
  registerSearchProvider(this: void, provider: WebSearchProvider): () => void;
  listSearchProviders(this: void): readonly WebSearchProviderInfo[];
  search(this: void, request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>;
}

declare module '@workspace/runtime' {
  interface Services {
    web: WebService;
  }
}
