import { createRuntime } from '@workspace/runtime';
import { expect, test, vi } from 'vitest';
import { WebError, type WebFetchProvider, type WebSearchProvider } from './contract.js';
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

function makeFetchProvider(
  id: string,
  overrides: Partial<WebFetchProvider> = {},
): WebFetchProvider {
  return {
    id,
    title: id.toUpperCase(),
    fetch: vi.fn<WebFetchProvider['fetch']>((request) =>
      Promise.resolve({
        url: request.url,
        finalUrl: request.url,
        contentType: 'text/markdown',
        content: `content from ${id}`,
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

  // A stale remover cannot remove a later registration, even for the same provider object.
  web.registerSearchProvider(first);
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

test('registers, lists, and disposes fetch providers while rejecting duplicates', async ({
  onTestFinished,
}) => {
  const runtime = await createRuntime([createWebHost()]);
  onTestFinished(() => runtime.dispose());
  const web = runtime.get('web');

  const http = makeFetchProvider('http', { description: 'Direct HTTP fetch' });
  const unregister = web.registerFetchProvider(http);

  expect(web.listFetchProviders()).toEqual([
    { id: 'http', title: 'HTTP', description: 'Direct HTTP fetch' },
  ]);
  expect(() => web.registerFetchProvider(makeFetchProvider('http'))).toThrowError(WebError);

  unregister();
  expect(web.listFetchProviders()).toEqual([]);

  web.registerFetchProvider(http);
  unregister();
  expect(web.listFetchProviders()).toHaveLength(1);
});

test('resolves fetch providers and enforces maxChars with surrogate-pair safety', async ({
  onTestFinished,
}) => {
  const runtime = await createRuntime([createWebHost({ fetchProvider: 'http' })]);
  onTestFinished(() => runtime.dispose());
  const web = runtime.get('web');

  await expect(web.fetch({ url: 'https://beluga.example' })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_CONFIGURED_MISSING',
  });

  web.registerFetchProvider(
    makeFetchProvider('http', {
      fetch: (request) =>
        Promise.resolve({
          url: request.url,
          finalUrl: request.url,
          contentType: 'text/plain',
          title: 'T'.repeat(500),
          content: 'ab😀cd',
          truncated: false,
        }),
    }),
  );
  web.registerFetchProvider(makeFetchProvider('exa'));

  // 'ab😀cd' has '😀' at UTF-16 indices 2..3; capping at 3 must not split the surrogate pair.
  const capped = await web.fetch({ url: 'https://beluga.example', maxChars: 3 });
  expect(capped.truncated).toBe(true);
  expect(capped.content).toBe('ab');
  expect(capped.title?.length).toBeLessThanOrEqual(300);
  expect(Buffer.from(capped.content, 'utf8').toString('utf8')).toBe(capped.content);

  await expect(web.fetch({ url: 'https://beluga.example', maxChars: 0 })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_ERROR',
  });

  const aborted = new AbortController();
  aborted.abort();
  await expect(web.fetch({ url: 'https://beluga.example' }, aborted.signal)).rejects.toMatchObject({
    code: 'WEB_ABORTED',
  });
});

test('auto-selects a unique usable fetch provider and rejects ambiguity', async ({
  onTestFinished,
}) => {
  const runtime = await createRuntime([createWebHost()]);
  onTestFinished(() => runtime.dispose());
  const web = runtime.get('web');

  await expect(web.fetch({ url: 'https://beluga.example' })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_UNAVAILABLE',
  });

  web.registerFetchProvider(makeFetchProvider('http'));
  const result = await web.fetch({ url: 'https://beluga.example' });
  expect(result.content).toBe('content from http');

  web.registerFetchProvider(makeFetchProvider('exa'));
  await expect(web.fetch({ url: 'https://beluga.example' })).rejects.toMatchObject({
    code: 'WEB_PROVIDER_AMBIGUOUS',
  });
});
