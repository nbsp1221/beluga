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

test('preserves raw whitespace and indentation for direct text, markdown, CSV, and JSON', async () => {
  const indentedMarkdown = '    const a = 1;\n    const b = 2;\n\n\n\n# Heading\n';
  const markdown = await extractWebContent({
    bytes: encoder.encode(indentedMarkdown),
    contentTypeHeader: 'text/markdown; charset=utf-8',
    url: 'https://docs.example/readme.md',
  });
  expect(markdown).toEqual({
    contentType: 'text/markdown',
    content: indentedMarkdown,
  });

  const csvWithNewlines = 'col1,col2\n"line1\n\n\nline2",ok\n';
  const csv = await extractWebContent({
    bytes: encoder.encode(csvWithNewlines),
    contentTypeHeader: 'text/csv; charset=utf-8',
    url: 'https://data.example/report.csv',
  });
  expect(csv).toEqual({
    contentType: 'text/csv',
    content: csvWithNewlines,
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

test('handles HTML fragments, text-only HTML, and empty HTML without throwing', async () => {
  const fragment = await extractWebContent({
    bytes: encoder.encode('<p>Service is available</p>'),
    contentTypeHeader: 'text/html',
    url: 'https://status.example/fragment',
  });
  expect(fragment.content).toContain('Service is available');
  expect(fragment.sourceContentType).toBe('text/html');

  const textOnly = await extractWebContent({
    bytes: encoder.encode('No service'),
    contentTypeHeader: 'text/html',
    url: 'https://status.example/plain',
  });
  expect(textOnly.content).toContain('No service');

  const empty = await extractWebContent({
    bytes: encoder.encode(''),
    contentTypeHeader: 'text/html',
    url: 'https://status.example/empty',
  });
  expect(empty.content).toBe('');
});

test('detects HTML encoding from meta charset, http-equiv, and BOM when header omits charset', async () => {
  const prefix = encoder.encode(
    '<!doctype html><html><head><meta charset="windows-1252"><title>Menu</title></head><body><main><p>caf',
  );
  const suffix = encoder.encode('</p></main></body></html>');
  const win1252Bytes = new Uint8Array(prefix.length + 1 + suffix.length);
  win1252Bytes.set(prefix, 0);
  win1252Bytes[prefix.length] = 0xe9; // 'é' in windows-1252
  win1252Bytes.set(suffix, prefix.length + 1);

  const metaDecoded = await extractWebContent({
    bytes: win1252Bytes,
    contentTypeHeader: 'text/html',
    url: 'https://example.com/cafe.html',
  });
  expect(metaDecoded.content).toContain('café');
  expect(metaDecoded.content).not.toContain('\ufffd');

  // UTF-16LE BOM + "<p>Hi</p>"
  const utf16Text = '<p>Hi</p>';
  const utf16Bytes = new Uint8Array(2 + utf16Text.length * 2);
  utf16Bytes[0] = 0xff;
  utf16Bytes[1] = 0xfe;
  for (let i = 0; i < utf16Text.length; i += 1) {
    utf16Bytes[2 + i * 2] = utf16Text.charCodeAt(i);
    utf16Bytes[2 + i * 2 + 1] = 0;
  }
  const bomDecoded = await extractWebContent({
    bytes: utf16Bytes,
    contentTypeHeader: 'text/html',
    url: 'https://example.com/utf16.html',
  });
  expect(bomDecoded.content).toContain('Hi');

  // Direct text still honors HTTP header charset.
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
