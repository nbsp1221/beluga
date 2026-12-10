import { Worker } from 'node:worker_threads';
import { fetch as undiciFetch } from 'undici';
import { expect, test, vi } from 'vitest';
import type { DnsLookupFn } from './ssrf.js';
import { type HttpFetchTransport, createHttpFetchClient } from './client.js';

function makeStreamResponse(
  chunks: Uint8Array[],
  init: { status?: number; headers?: Record<string, string> } = {},
) {
  const status = init.status ?? 200;
  const headers = new Headers(init.headers);
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });

  return {
    response: {
      status,
      ok: status >= 200 && status < 300,
      headers,
      body,
      arrayBuffer: () => {
        const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return Promise.resolve(out.buffer);
      },
    },
    wasCancelled: () => cancelled,
  };
}

test('fetches markdown directly and follows safe redirects while reporting finalUrl', async () => {
  const transport = vi.fn<HttpFetchTransport>((url) => {
    if (url === 'https://docs.example/start') {
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: '/final' },
        }),
      );
    }
    return Promise.resolve(
      new Response('# Final Page\n\nBody text.', {
        status: 200,
        headers: { 'content-type': 'text/markdown; charset=utf-8' },
      }),
    );
  });

  const client = createHttpFetchClient({ fetch: transport });
  const result = await client.fetch({ url: 'https://docs.example/start' });

  expect(result).toEqual({
    url: 'https://docs.example/start',
    finalUrl: 'https://docs.example/final',
    contentType: 'text/markdown',
    redirectCount: 1,
    content: '# Final Page\n\nBody text.',
    truncated: false,
  });
  expect(transport).toHaveBeenCalledTimes(2);
  expect(transport.mock.calls[0]?.[1].headers.Accept).toContain('text/markdown');
  await client.close();
});

test('blocks redirects targeting private or metadata IPs and enforces maxRedirects', async () => {
  const ssrfRedirect = vi.fn<HttpFetchTransport>(() =>
    Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
    ),
  );

  const client1 = createHttpFetchClient({ fetch: ssrfRedirect });
  await expect(client1.fetch({ url: 'https://docs.example/bounce' })).rejects.toMatchObject({
    code: 'WEB_BLOCKED_URL',
  });
  expect(ssrfRedirect).toHaveBeenCalledTimes(1);
  await client1.close();

  const loopRedirect = vi.fn<HttpFetchTransport>(() =>
    Promise.resolve(
      new Response(null, {
        status: 301,
        headers: { location: 'https://docs.example/loop' },
      }),
    ),
  );

  const client2 = createHttpFetchClient({ fetch: loopRedirect, maxRedirects: 2 });
  await expect(client2.fetch({ url: 'https://docs.example/loop' })).rejects.toMatchObject({
    code: 'WEB_TOO_MANY_REDIRECTS',
  });
  expect(loopRedirect).toHaveBeenCalledTimes(3);
  await client2.close();
});

test('blocks DNS rebinding to loopback through the real undici Agent lookup hook', async () => {
  const rebindLookup = vi.fn<DnsLookupFn>((_host, _opts, cb) => {
    cb(null, [{ address: '127.0.0.1', family: 4 }]);
  });

  const client = createHttpFetchClient({ lookup: rebindLookup, timeoutMs: 2_000 });
  await expect(client.fetch({ url: 'http://rebind.example/secret' })).rejects.toMatchObject({
    code: 'WEB_BLOCKED_URL',
  });
  expect(rebindLookup).toHaveBeenCalled();
  await client.close();
});

test('rejects unsupported content types, rate limits, HTTP errors, and oversized bodies early', async () => {
  const binary = makeStreamResponse([new Uint8Array([1, 2, 3])], {
    headers: { 'content-type': 'image/png' },
  });
  const clientBinary = createHttpFetchClient({
    fetch: () => Promise.resolve(binary.response),
  });
  await expect(clientBinary.fetch({ url: 'https://docs.example/logo.png' })).rejects.toMatchObject({
    code: 'WEB_UNSUPPORTED_CONTENT_TYPE',
  });
  expect(binary.wasCancelled()).toBe(true);
  await clientBinary.close();

  const oversized = makeStreamResponse(
    [new Uint8Array(64), new Uint8Array(64), new Uint8Array(64)],
    { headers: { 'content-type': 'text/plain' } },
  );
  const clientLarge = createHttpFetchClient({
    maxBytes: 100,
    fetch: () => Promise.resolve(oversized.response),
  });
  await expect(clientLarge.fetch({ url: 'https://docs.example/huge.txt' })).rejects.toMatchObject({
    code: 'WEB_RESPONSE_TOO_LARGE',
  });
  expect(oversized.wasCancelled()).toBe(true);
  await clientLarge.close();

  const clientRateLimited = createHttpFetchClient({
    fetch: () => Promise.resolve(new Response('slow down', { status: 429 })),
  });
  await expect(
    clientRateLimited.fetch({ url: 'https://docs.example/limited' }),
  ).rejects.toMatchObject({
    code: 'WEB_RATE_LIMITED',
  });
  await clientRateLimited.close();

  const clientNotFound = createHttpFetchClient({
    fetch: () => Promise.resolve(new Response('missing', { status: 404 })),
  });
  await expect(clientNotFound.fetch({ url: 'https://docs.example/missing' })).rejects.toMatchObject(
    {
      code: 'WEB_PROVIDER_ERROR',
    },
  );
  await clientNotFound.close();
});

test('classifies timeouts and caller aborts cleanly across body reads', async () => {
  const slowTransport: HttpFetchTransport = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(
          init.signal.reason instanceof Error
            ? init.signal.reason
            : new DOMException('Aborted', 'AbortError'),
        );
      });
    });

  const timeoutClient = createHttpFetchClient({ fetch: slowTransport, timeoutMs: 25 });
  await expect(timeoutClient.fetch({ url: 'https://docs.example/slow' })).rejects.toMatchObject({
    code: 'WEB_TIMEOUT',
  });
  await timeoutClient.close();

  const abortController = new AbortController();
  const abortClient = createHttpFetchClient({ fetch: slowTransport, timeoutMs: 5_000 });
  const promise = abortClient.fetch({ url: 'https://docs.example/slow' }, abortController.signal);
  abortController.abort();
  await expect(promise).rejects.toMatchObject({
    code: 'WEB_ABORTED',
  });
  await abortClient.close();
});

test('keeps SSRF lookup protection active when a custom fetch wrapper forwards to undici', async () => {
  const rebindLookup = vi.fn<DnsLookupFn>((_host, _opts, cb) => {
    cb(null, [{ address: '127.0.0.1', family: 4 }]);
  });
  const forwardingWrapper = vi.fn<HttpFetchTransport>((input, init) => {
    expect(init.dispatcher).toBeDefined();
    return undiciFetch(input, {
      method: init.method,
      headers: init.headers,
      redirect: init.redirect,
      signal: init.signal,
      dispatcher: init.dispatcher,
    });
  });

  const client = createHttpFetchClient({
    lookup: rebindLookup,
    fetch: forwardingWrapper,
    timeoutMs: 2_000,
  });

  await expect(client.fetch({ url: 'http://wrapped-rebind.example/' })).rejects.toMatchObject({
    code: 'WEB_BLOCKED_URL',
  });
  expect(forwardingWrapper).toHaveBeenCalledTimes(1);
  expect(rebindLookup).toHaveBeenCalled();
  await client.close();
});

test('enforces fetch timeout during worker HTML extraction without blocking the event loop', async () => {
  const paragraphs = Array.from(
    { length: 400 },
    (_, i) =>
      `<p>Paragraph ${i}: Beluga fetches public pages safely with worker-isolated HTML extraction.</p>`,
  ).join('\n');
  const html = `<!doctype html><html><head><title>Large</title></head><body><main><article>${paragraphs}</article></main></body></html>`;

  const client = createHttpFetchClient({
    timeoutMs: 5,
    fetch: () =>
      Promise.resolve(
        new Response(html, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      ),
  });

  await expect(client.fetch({ url: 'https://docs.example/large.html' })).rejects.toMatchObject({
    code: 'WEB_TIMEOUT',
  });
  await client.close();
});

test('aborts in-flight body reads on close() so no worker starts after shutdown', async () => {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });

  const client = createHttpFetchClient({
    timeoutMs: 10_000,
    fetch: (_url, init) => {
      init.signal.addEventListener(
        'abort',
        () => {
          try {
            streamController?.error(new DOMException('Closed', 'AbortError'));
          } catch {
            // Stream already closed.
          }
        },
        { once: true },
      );
      return Promise.resolve({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        body,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      });
    },
  });

  const pending = client.fetch({ url: 'https://docs.example/slow-body.html' });
  await Promise.resolve();
  await client.close();

  await expect(pending).rejects.toMatchObject({ code: 'WEB_ABORTED' });
  await expect(client.fetch({ url: 'https://docs.example/after-close' })).rejects.toMatchObject({
    code: 'WEB_ABORTED',
  });
});

test('cancels stalled ReadableStream bodies that ignore init.signal on timeout and close()', async () => {
  const createUnresponsiveStream = () =>
    new ReadableStream<Uint8Array>({
      start() {
        // Intentionally never enqueues or closes and does not listen to init.signal.
      },
    });

  const timeoutClient = createHttpFetchClient({
    timeoutMs: 30,
    fetch: () =>
      Promise.resolve({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/plain; charset=utf-8' }),
        body: createUnresponsiveStream(),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      }),
  });

  await expect(
    timeoutClient.fetch({ url: 'https://docs.example/stalled-timeout' }),
  ).rejects.toMatchObject({ code: 'WEB_TIMEOUT' });
  await timeoutClient.close();

  const closeClient = createHttpFetchClient({
    timeoutMs: 10_000,
    fetch: () =>
      Promise.resolve({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'text/plain; charset=utf-8' }),
        body: createUnresponsiveStream(),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      }),
  });

  const pendingError = closeClient.fetch({ url: 'https://docs.example/stalled-close' }).then(
    () => undefined,
    (error: unknown) => error,
  );
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 15);
  });
  await closeClient.close();
  expect(await pendingError).toMatchObject({ code: 'WEB_ABORTED' });
});

test('does not block close() when an aborted transport resolves with an unread Response.clone()', async () => {
  let resolveFetch: ((response: Response) => void) | undefined;
  const original = new Response('0123456789', {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
  const cloned = original.clone();

  const client = createHttpFetchClient({
    timeoutMs: 100,
    fetch: () =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
  });

  const pendingError = client.fetch({ url: 'https://docs.example/cloned-abort' }).then(
    () => undefined,
    (error: unknown) => error,
  );
  await Promise.resolve();

  const closePromise = client.close();
  resolveFetch?.(cloned);

  // Must finish promptly without waiting for the unread sibling `original` branch.
  await closePromise;
  expect(await pendingError).toMatchObject({ code: 'WEB_ABORTED' });

  // Clean up unread sibling branch after verifying close() already settled.
  await original.body?.cancel();
});

test('awaits active HTML extraction worker termination before close() resolves', async () => {
  let markWorkerPosted: (() => void) | undefined;
  const workerPosted = new Promise<void>((resolve) => {
    markWorkerPosted = resolve;
  });
  let terminationFinished = false;
  let terminateCalls = 0;

  const postSpy = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    ...args: Parameters<Worker['postMessage']>
  ) {
    markWorkerPosted?.();
    postSpy.mockRestore();
    this.postMessage(...args);
  });

  const terminateSpy = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(function (
    this: Worker,
  ) {
    terminateCalls += 1;
    terminateSpy.mockRestore();
    return new Promise<number>((resolve, reject) => {
      setTimeout(() => {
        this.terminate().then((code) => {
          terminationFinished = true;
          resolve(code);
        }, reject);
      }, 40);
    });
  });

  try {
    const paragraphs = Array.from(
      { length: 400 },
      (_, i) =>
        `<p>Paragraph ${i}: Beluga isolates HTML extraction in a dedicated worker thread for safe termination.</p>`,
    ).join('\n');
    const html = `<!doctype html><html><head><title>Large</title></head><body><main><article>${paragraphs}</article></main></body></html>`;

    const client = createHttpFetchClient({
      timeoutMs: 10_000,
      fetch: () =>
        Promise.resolve(
          new Response(html, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        ),
    });

    const pendingError = client.fetch({ url: 'https://docs.example/large-worker-close.html' }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await workerPosted;

    await client.close();
    expect(terminateCalls).toBe(1);
    expect(terminationFinished).toBe(true);
    expect(await pendingError).toMatchObject({ code: 'WEB_ABORTED' });
  } finally {
    postSpy.mockRestore();
    terminateSpy.mockRestore();
  }
});

test('importing HTML extraction or worker modules inside another Node worker does not hijack parentPort', async () => {
  const extractHtmlUrl = new URL('./extract-html.ts', import.meta.url).href;
  const extractWorkerUrl = new URL('./extract-worker.ts', import.meta.url).href;
  const worker = new Worker(
    `
      import { parentPort } from 'node:worker_threads';
      await import(${JSON.stringify(extractHtmlUrl)});
      await import(${JSON.stringify(extractWorkerUrl)});
      parentPort.on('message', (msg) => {
        parentPort.postMessage({ echo: msg });
      });
      parentPort.postMessage({ ready: true });
    `,
    { eval: true, execArgv: [] },
  );

  try {
    await new Promise<void>((resolve, reject) => {
      worker.once('error', reject);
      worker.once('message', (msg: { ready?: boolean }) => {
        if (msg.ready) {
          resolve();
        }
      });
    });

    const replies: unknown[] = [];
    worker.on('message', (msg) => replies.push(msg));
    worker.postMessage({ hello: 'app-worker' });

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
    expect(replies).toEqual([{ echo: { hello: 'app-worker' } }]);
  } finally {
    await worker.terminate();
  }
});
