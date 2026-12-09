import { expect, test } from 'vitest';
import { extractWebContent, isSupportedContentType, parseContentTypeHeader } from './extract.js';

const encoder = new TextEncoder();

test('parses content types and rejects binary MIME types', () => {
  expect(parseContentTypeHeader('text/html; charset="UTF-8"')).toEqual({
    mime: 'text/html',
    charset: 'UTF-8',
  });
  expect(parseContentTypeHeader(null)).toEqual({ mime: 'text/plain' });

  expect(isSupportedContentType('text/markdown; charset=utf-8')).toBe(true);
  expect(isSupportedContentType('text/html')).toBe(true);
  expect(isSupportedContentType('application/json')).toBe(true);
  expect(isSupportedContentType('application/ld+json')).toBe(true);
  expect(isSupportedContentType('application/atom+xml')).toBe(true);

  expect(isSupportedContentType('application/pdf')).toBe(false);
  expect(isSupportedContentType('image/png')).toBe(false);
  expect(isSupportedContentType('application/octet-stream')).toBe(false);
});

test('passes markdown, plain text, and JSON straight through without HTML parsing', async () => {
  const markdown = await extractWebContent({
    bytes: encoder.encode('# Beluga\n\n\n\nDirect markdown content.\n'),
    contentTypeHeader: 'text/markdown; charset=utf-8',
    url: 'https://docs.example/readme.md',
  });
  expect(markdown).toEqual({
    contentType: 'text/markdown',
    content: '# Beluga\n\nDirect markdown content.',
  });

  const json = await extractWebContent({
    bytes: encoder.encode('{"name":"beluga","version":1}'),
    contentTypeHeader: 'application/json',
    url: 'https://api.example/info',
  });
  expect(json).toEqual({
    contentType: 'application/json',
    content: '{"name":"beluga","version":1}',
  });
});

test('extracts main HTML article content as Markdown while removing boilerplate', async () => {
  const html = `<!doctype html>
  <html lang="en">
    <head>
      <title>Beluga Web Fetch Guide</title>
      <meta name="author" content="Beluga Team" />
      <style>.nav { color: red; }</style>
    </head>
    <body>
      <header><nav><a href="/home">Home</a> <a href="/pricing">Pricing</a></nav></header>
      <main>
        <article>
          <h1>Beluga Web Fetch Guide</h1>
          <p>Beluga fetches public web pages safely with SSRF protection and clean Markdown output.</p>
          <p>Read the <a href="/docs/security">security model</a> for full details on blocked IP ranges and redirect checks.</p>
          <pre><code class="language-ts">const result = await web.fetch({ url: 'https://example.com' });</code></pre>
        </article>
      </main>
      <footer>Copyright 2026</footer>
      <script>window.__secret = true;</script>
    </body>
  </html>`;

  const extracted = await extractWebContent({
    bytes: encoder.encode(html),
    contentTypeHeader: 'text/html; charset=utf-8',
    url: 'https://beluga.example/guides/web-fetch',
  });

  expect(extracted.contentType).toBe('text/markdown');
  expect(extracted.sourceContentType).toBe('text/html');
  expect(extracted.title).toBe('Beluga Web Fetch Guide');
  expect(extracted.author).toBe('Beluga Team');
  expect(extracted.content).toContain('Beluga fetches public web pages safely');
  expect(extracted.content).toContain('web.fetch');
  expect(extracted.content).not.toContain('window.__secret');
  expect(extracted.content).not.toContain('.nav { color: red; }');
});

test('falls back to plain text when HTML has minimal structure and respects non-UTF-8 charsets', async () => {
  const minimalHtml =
    '<html><head><title>Status</title></head><body><script>bad()</script><div>OK</div></body></html>';
  const extracted = await extractWebContent({
    bytes: encoder.encode(minimalHtml),
    contentTypeHeader: 'text/html',
    url: 'https://status.example/',
  });

  expect(extracted.content).toContain('OK');
  expect(extracted.content).not.toContain('bad()');

  // ISO-8859-1 byte 0xe9 decodes to 'é'.
  const latin1 = await extractWebContent({
    bytes: new Uint8Array([0x63, 0x61, 0x66, 0xe9]),
    contentTypeHeader: 'text/plain; charset=iso-8859-1',
    url: 'https://example.com/cafe.txt',
  });
  expect(latin1.content).toBe('café');
});

test('rejects unsupported binary content types with WEB_UNSUPPORTED_CONTENT_TYPE', async () => {
  await expect(
    extractWebContent({
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      contentTypeHeader: 'application/pdf',
      url: 'https://example.com/report.pdf',
    }),
  ).rejects.toMatchObject({
    code: 'WEB_UNSUPPORTED_CONTENT_TYPE',
  });
});
