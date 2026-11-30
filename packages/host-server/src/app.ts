import { loadPi } from '@workspace/host-plugins/pi/tool';
import { createRuntime } from '@workspace/runtime';
import { type HostOptions, hostPlugins } from './product.js';

let connectedHostActive = false;

export async function createHost(options: HostOptions = {}) {
  if (options.web && (!options.auth || !options.harness)) {
    throw new Error('The connected website requires authentication and a harness.');
  }

  if (!options.harness) {
    return startHost(options);
  }
  if (connectedHostActive) {
    throw new Error('A connected Beluga Host is already active in this process.');
  }

  // Flue's process-wide state and startup recovery both need exclusive ownership.
  connectedHostActive = true;
  try {
    loadPi();
    const host = await startHost(options);
    let disposal: Promise<void> | undefined;
    return {
      ...host,
      dispose: () =>
        (disposal ??= host.dispose().finally(() => {
          connectedHostActive = false;
        })),
    };
  } catch (error) {
    connectedHostActive = false;
    throw error;
  }
}

async function startHost(options: HostOptions) {
  const runtime = await createRuntime(hostPlugins(options));
  const http = runtime.get('http');
  const harness = options.harness ? runtime.get('harness') : undefined;
  const auth = options.auth ? runtime.get('auth') : undefined;

  return {
    async fetch(this: void, request: Request): Promise<Response> {
      const { pathname, search } = new URL(request.url);

      if (options.web && auth && !pathname.startsWith('/api/')) {
        if (
          pathname !== '/login' &&
          !pathname.startsWith('/assets/') &&
          !(await auth.authenticate(request))
        ) {
          return new Response(null, {
            status: 302,
            headers: {
              'Location': `/login?next=${encodeURIComponent(pathname + search)}`,
              'Cache-Control': 'no-store',
            },
          });
        }
        return options.web.fetch(request);
      }
      return http.fetch(request);
    },
    authenticate: (request: Request) => auth?.authenticate(request) ?? false,
    abortConversations: () => harness?.abortConversations(),
    dispose: () => runtime.dispose(),
  };
}
