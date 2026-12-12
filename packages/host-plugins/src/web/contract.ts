export type WebErrorCode =
  | 'WEB_PROVIDER_CONFIGURED_MISSING'
  | 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE'
  | 'WEB_PROVIDER_UNAVAILABLE'
  | 'WEB_PROVIDER_AMBIGUOUS'
  | 'WEB_DUPLICATE_PROVIDER'
  | 'WEB_INVALID_URL'
  | 'WEB_BLOCKED_URL'
  | 'WEB_UNSUPPORTED_CONTENT_TYPE'
  | 'WEB_RESPONSE_TOO_LARGE'
  | 'WEB_TOO_MANY_REDIRECTS'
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

export interface WebFetchRequest {
  readonly url: string;
  readonly maxChars?: number;
}

export interface WebFetchResult {
  readonly url: string;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly sourceContentType?: string;
  readonly redirectCount?: number;
  readonly content: string;
  readonly title?: string;
  readonly author?: string;
  readonly publishedAt?: string;
  readonly truncated: boolean;
}

export interface WebFetchProviderInfo {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
}

export interface WebFetchProvider extends WebFetchProviderInfo {
  available?(this: void): boolean;
  fetch(this: void, request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>;
}

export interface WebService {
  registerSearchProvider(this: void, provider: WebSearchProvider): () => void;
  listSearchProviders(this: void): readonly WebSearchProviderInfo[];
  search(this: void, request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>;
  registerFetchProvider(this: void, provider: WebFetchProvider): () => void;
  listFetchProviders(this: void): readonly WebFetchProviderInfo[];
  fetch(this: void, request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>;
}

declare module '@workspace/runtime' {
  interface Services {
    web: WebService;
  }
}
