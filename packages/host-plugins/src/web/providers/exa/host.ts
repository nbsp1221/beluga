import type { Plugin } from '@workspace/runtime';
import '../../contract.js';
import { type ExaSearchOptions, createExaSearchClient } from './client.js';

export function createExaWebSearchHost(options: ExaSearchOptions = {}): Plugin {
  return {
    id: 'web-search-exa',
    requires: ['web'],
    provides: [],
    setup(context) {
      const search = createExaSearchClient({
        apiKey: () => process.env.EXA_API_KEY,
        ...options,
      });
      const unregister = context.get('web').registerSearchProvider({
        id: 'exa',
        title: 'Exa',
        description:
          'Searches the public web via Exa public MCP by default, or Exa REST API when EXA_API_KEY is set.',
        search,
      });
      context.onDispose(unregister);
    },
  };
}
