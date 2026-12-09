import { isMainThread, parentPort } from 'node:worker_threads';
import { Defuddle } from 'defuddle/node';
import htmlEncodingSniffer from 'html-encoding-sniffer';
import { parseHTML } from 'linkedom';

export interface ExtractHtmlInput {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly charset?: string;
  readonly url: string;
}

export interface ExtractHtmlOutput {
  readonly contentType: string;
  readonly sourceContentType: string;
  readonly content: string;
  readonly title?: string;
  readonly author?: string;
  readonly publishedAt?: string;
}

type WorkerResponse =
  | { readonly ok: true; readonly result: ExtractHtmlOutput }
  | { readonly ok: false; readonly message: string };

function decodeWithLabel(bytes: Uint8Array, encoding: string): string {
  try {
    return new TextDecoder(encoding, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function cleanOptionalText(value: string | undefined): string | undefined {
  const trimmed = value?.replace(/\s+/g, ' ').trim();
  return trimmed || undefined;
}

function normalizeBlankLines(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeHtmlDocument(html: string): string {
  if (!html.trim()) {
    return '<!doctype html><html><head></head><body></body></html>';
  }
  if (/<html[\s>]/i.test(html)) {
    return html;
  }
  if (/<body[\s>]/i.test(html)) {
    return `<!doctype html><html>${html}</html>`;
  }
  return `<!doctype html><html><head></head><body>${html}</body></html>`;
}

function createLinkedomDocument(html: string, url: string): Document {
  const { document } = parseHTML(html);
  const styleSheets: unknown = Reflect.get(document, 'styleSheets');
  if (!styleSheets) {
    Reflect.set(document, 'styleSheets', []);
  }
  const view = document.defaultView;
  if (view) {
    const getComputedStyle: unknown = Reflect.get(view, 'getComputedStyle');
    if (typeof getComputedStyle !== 'function') {
      Reflect.set(view, 'getComputedStyle', () => ({ display: '' }));
    }
  }
  Reflect.set(document, 'URL', url);
  return document;
}

function extractFallbackPlainText(html: string): { content: string; title?: string } {
  const { document } = parseHTML(html);
  const titleNode = document.querySelector('title');
  const title = cleanOptionalText(titleNode ? titleNode.textContent : undefined);
  for (const node of document.querySelectorAll('script, style, noscript, svg, template')) {
    node.remove();
  }
  const root =
    document.querySelector('main, article') ??
    document.querySelector('body') ??
    document.querySelector('*');
  const raw = root ? root.textContent : '';
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  return { content: lines.join('\n'), ...(title ? { title } : {}) };
}

export async function extractHtmlContent({
  bytes,
  mime,
  charset,
  url,
}: ExtractHtmlInput): Promise<ExtractHtmlOutput> {
  const encoding = htmlEncodingSniffer(bytes, {
    xml: mime === 'application/xhtml+xml',
    ...(charset ? { transportLayerEncodingLabel: charset } : {}),
    defaultEncoding: 'UTF-8',
  });
  const decoded = decodeWithLabel(bytes, encoding);
  const normalizedHtml = normalizeHtmlDocument(decoded);

  try {
    const doc = createLinkedomDocument(normalizedHtml, url);
    const extracted = await Defuddle(doc, url, {
      markdown: true,
      useAsync: false,
    });
    const content = normalizeBlankLines(extracted.content);
    const title = cleanOptionalText(extracted.title);
    const author = cleanOptionalText(extracted.author);
    const publishedAt = cleanOptionalText(extracted.published);

    if (content) {
      return {
        contentType: 'text/markdown',
        sourceContentType: mime,
        content,
        ...(title ? { title } : {}),
        ...(author ? { author } : {}),
        ...(publishedAt ? { publishedAt } : {}),
      };
    }

    const fallback = extractFallbackPlainText(normalizedHtml);
    return {
      contentType: 'text/plain',
      sourceContentType: mime,
      content: fallback.content,
      ...((title ?? fallback.title) ? { title: title ?? fallback.title } : {}),
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    };
  } catch {
    const fallback = extractFallbackPlainText(normalizedHtml);
    return {
      contentType: 'text/plain',
      sourceContentType: mime,
      content: fallback.content,
      ...(fallback.title ? { title: fallback.title } : {}),
    };
  }
}

if (!isMainThread && parentPort) {
  const port = parentPort;
  port.on('message', (payload: ExtractHtmlInput) => {
    void extractHtmlContent(payload).then(
      (result) => {
        const message: WorkerResponse = { ok: true, result };
        port.postMessage(message);
      },
      (error: unknown) => {
        const message: WorkerResponse = {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        };
        port.postMessage(message);
      },
    );
  });
}
