import { createRuntime } from '@workspace/runtime';
import { expect, test, vi } from 'vitest';
import { WebError, type WebSearchProvider } from './contract.js';
import { createWebHost } from './host.js';

function makeProvider(id: string, overrides: Partial<WebSearchProvider> = {}): WebSearchProvider {
  return {
    id,
    title: id.toUpperCase(),
    search: vi.fn(() =>
      Promise.resolve({
        sources: [{ url: `https://${id}.example/1`, title: `${id} result` }],
        truncated: false,
      }),
    ),
    ...overrides,
  };
}

test('registers, lists, and disposes search providers while rejecting duplicates', async ({
  onTestFinished,
}) => {
  const runtime = await createRuntime([createWebHost()]);
  onTestFinished(() => runtime.dispose());
  const web = runtime.get('web');

  const first = makeProvider('exa', { description: 'Exa search' });
  const unregister = web.registerSearchProvider(first);

  expect(web.listSearchProviders()).toEqual([
    { id: 'exa', title: 'EXA', description: 'Exa search' },
  ]);
  expect(() => web.registerSearchProvider(makeProvider('exa'))).toThrowError(WebError);

  unregister();
  expect(web.listSearchProviders()).toEqual([]);

  // A stale remover cannot remove a later registration with the same id.
  const replacement = makeProvider('exa');
  web.registerSearchProvider(replacement);
  unregister();
  expect(web.listSearchProviders()).toHaveLength(1);
});

test('auto-selects a unique usable provider and reports missing or ambiguous providers', async ({
  onTestFinished,
}) => {
  const runtime = await createRuntime([createWebHost()]);
  onTestFinished(() => runtime.dispose());
  const web = runtime.get('web');

  await expect(web.search({ query: 'beluga' })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_UNAVAILABLE',
  });

  const unavailable = makeProvider('offline', { available: () => false });
  web.registerSearchProvider(unavailable);
  await expect(web.search({ query: 'beluga' })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_UNAVAILABLE',
  });

  const primary = makeProvider('exa');
  web.registerSearchProvider(primary);
  const result = await web.search({ query: 'beluga' });
  expect(result.sources[0]?.url).toBe('https://exa.example/1');

  const secondary = makeProvider('brave');
  web.registerSearchProvider(secondary);
  await expect(web.search({ query: 'beluga' })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_AMBIGUOUS',
  });
});

test('uses a configured searchProvider and enforces maxResults truncation', async ({
  onTestFinished,
}) => {
  const runtime = await createRuntime([createWebHost({ searchProvider: 'exa' })]);
  onTestFinished(() => runtime.dispose());
  const web = runtime.get('web');

  await expect(web.search({ query: 'beluga' })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_CONFIGURED_MISSING',
  });

  let usable = false;
  web.registerSearchProvider(
    makeProvider('exa', {
      available: () => usable,
      search: () =>
        Promise.resolve({
          sources: [
            { url: 'https://exa.example/1' },
            { url: 'https://exa.example/2' },
            { url: 'https://exa.example/3' },
          ],
          truncated: false,
        }),
    }),
  );
  web.registerSearchProvider(makeProvider('brave'));

  await expect(web.search({ query: 'beluga' })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
  });

  usable = true;
  const capped = await web.search({ query: 'beluga', maxResults: 2 });
  expect(capped).toEqual({
    sources: [{ url: 'https://exa.example/1' }, { url: 'https://exa.example/2' }],
    truncated: true,
  });

  const aborted = new AbortController();
  aborted.abort();
  await expect(web.search({ query: 'beluga' }, aborted.signal)).rejects.toMatchObject({
    code: 'WEB_ABORTED',
  });
});
