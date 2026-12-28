import type { Plugin } from '@workspace/runtime';
import { createClientProduct } from '@workspace/client/bootstrap/product';

export async function createProduct(
  connected = false,
  options: {
    fetchHost?: typeof fetch;
    prefix?: string;
    workspaceStorageKey?: string;
    draftHostScope?: string;
    hostLabel?: string;
    sessionUrl?: (id: string) => string;
    plugins?: Plugin[];
  } = {},
) {
  if (!connected) {
    const { demoData } = await import('@workspace/client/bootstrap/demo');

    return createClientProduct({ connected, data: demoData, plugins: options.plugins });
  }

  const [
    { createConnectedPlugins },
    { modelProvidersClient },
    { mcpClient },
    { agentPresetsClient },
  ] = await Promise.all([
    import('@workspace/client/bootstrap/connected'),
    import('@workspace/client/model-providers'),
    import('@workspace/client/mcp'),
    import('@workspace/client/agent-presets'),
  ]);

  return createClientProduct({
    connected,
    data: createConnectedPlugins(options),
    plugins: [...(options.plugins ?? []), modelProvidersClient, mcpClient, agentPresetsClient],
  });
}
