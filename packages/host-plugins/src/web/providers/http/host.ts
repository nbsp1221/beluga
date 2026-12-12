import type { Plugin } from '@workspace/runtime';
import '../../contract.js';
import { type HttpFetchClientOptions, createHttpFetchClient } from './client.js';

export const httpWebFetchProviderId = 'http';

export function createHttpWebFetchHost(options: HttpFetchClientOptions = {}): Plugin {
  return {
    id: 'web-fetch-http',
    requires: ['web'],
    provides: [],
    setup(context) {
      const web = context.get('web');
      const client = createHttpFetchClient(options);
      const unregister = web.registerFetchProvider({
        id: httpWebFetchProviderId,
        title: 'Direct HTTP(S)',
        description:
          'Fetch public HTTP(S) web pages directly with SSRF protection and Markdown extraction.',
        fetch: (request, signal) => client.fetch(request, signal),
      });

      context.onDispose(async () => {
        unregister();
        await client.close();
      });
    },
  };
}
