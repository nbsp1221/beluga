import { QueryClient, isCancelledError } from '@tanstack/query-core';
import { PROVIDERS_PATH, providerSettingsSchema } from '@workspace/protocol/host';
import type { HostRequest } from '../../../transport/host-http.js';
import type { ModelCatalog, ModelProvidersClient } from '../contract.js';

const queryKey = ['model-providers'] as const;

function toCatalog(settings: ReturnType<typeof providerSettingsSchema.parse>): ModelCatalog {
  return {
    models: settings.providers.flatMap((provider) => provider.models),
    defaultModel: settings.defaultModel,
    settings,
  };
}

export function createConnectedModelProviders(
  request: HostRequest,
  initial: ModelCatalog,
  queryClient: QueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  }),
): ModelProvidersClient {
  queryClient.setQueryDefaults(queryKey, { gcTime: Infinity });
  queryClient.setQueryData(queryKey, initial);

  const getSnapshot = () => queryClient.getQueryData<ModelCatalog>(queryKey) ?? initial;

  const subscribe = (listener: () => void) => {
    let previous = getSnapshot();
    return queryClient.getQueryCache().subscribe(() => {
      const next = getSnapshot();
      if (next !== previous) {
        previous = next;
        listener();
      }
    });
  };

  const apply = async (response: Promise<unknown>) => {
    const settings = providerSettingsSchema.parse(await response);
    // Cancel any read started before this mutation completed so it cannot overwrite the catalog.
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, toCatalog(settings));
    return settings;
  };

  return {
    getSnapshot,
    subscribe,
    async refresh() {
      try {
        await queryClient.fetchQuery({
          queryKey,
          staleTime: 0,
          queryFn: async () =>
            toCatalog(providerSettingsSchema.parse(await request(PROVIDERS_PATH))),
        });
      } catch (error) {
        if (!isCancelledError(error)) {
          throw error;
        }
      }
    },
    connectProvider(connection) {
      return apply(request(PROVIDERS_PATH, connection));
    },
    connectCodex() {
      return apply(request(`${PROVIDERS_PATH}/openai-codex`, undefined, 'PUT'));
    },
    disconnectProvider(id) {
      return apply(request(`${PROVIDERS_PATH}/${encodeURIComponent(id)}`, undefined, 'DELETE'));
    },
    setDefaultModel(model) {
      return apply(request(`${PROVIDERS_PATH}/default-model`, { model }, 'PUT'));
    },
  };
}
