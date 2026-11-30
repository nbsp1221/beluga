import type { Plugin } from '@workspace/runtime';
import { setProvider } from '@flue/runtime';
import { PROVIDERS_PATH, type RunSettings } from '@workspace/protocol/host';
import { Hono } from 'hono';
import '../http/contract.js';
import '../trajectory/contract.js';
import '../workspace/services.js';
import type { OpenModelProviders } from './contract.js';
import { mountProviders } from './http.js';

export function createModelProvidersHost(openProviders: OpenModelProviders): Plugin {
  return {
    id: 'model-providers',
    requires: ['apiRoutes', 'workspaceCatalog', 'trajectory'],
    provides: ['hostModelProviders'],
    setup(context) {
      const apiRoutes = context.get('apiRoutes');
      const catalog = context.get('workspaceCatalog');
      const trajectory = context.get('trajectory');

      const providers = openProviders((provider) =>
        setProvider(trajectory.observeProvider(provider)),
      );
      context.onDispose(() => providers.close());

      trajectory.bindModelContext((providerId, modelId) =>
        providers.contextWindow(providerId, modelId),
      );

      const app = new Hono();
      mountProviders(app, providers, catalog);
      context.onDispose(
        apiRoutes.register({
          id: 'model-providers',
          match: (pathname) =>
            pathname === PROVIDERS_PATH || pathname.startsWith(`${PROVIDERS_PATH}/`),
          fetch: app.fetch,
        }),
      );

      const availableModels = async () =>
        (await providers.list()).flatMap((provider) => provider.models);

      const supportsRunSettings = async ({ model, effort }: RunSettings) => {
        const option = (await availableModels()).find(({ id }) => id === model);
        return option !== undefined && (effort === 'default' || option.efforts.includes(effort));
      };

      context.provide('hostModelProviders', {
        availableModels,
        supportsRunSettings,
        contextWindow: providers.contextWindow,
      });
    },
  };
}
