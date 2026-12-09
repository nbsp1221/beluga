import { Defuddle } from 'defuddle/node';
import { parseHTML } from 'linkedom';
import { WebError } from '../../contract.js';

export interface ExtractedWebContent {
  readonly contentType: string;
  readonly sourceContentType?: string;
  readonly content: string;
  readonly title?: string;
  readonly author?: string;
  readonly publishedAt?: string;
}

interface ParsedContentType {
  readonly mime: string;
  readonly charset?: string;
}

const HTML_MIMES = new Set(['text/html', 'application/xhtml+xml']);
const DIRECT_TEXT_MIMES = new Set([
  'text/markdown',
  'text/x-markdown',
  'text/plain',
  'text/csv',
  'text/tab-separated-values',
  'text/xml',
  'application/json',
  'application/xml',
  'application/rss+xml',
  'application/atom+xml',
  'application/yaml',
  'application/x-yaml',
  'application/javascript',
  'text/javascript',
]);

export function parseContentTypeHeader(header: string | null | undefined): ParsedContentType {
  if (!header) {
    return { mime: 'text/plain' };
  }
  const [rawMime = '', ...params] = header.split(';');
  const mime = rawMime.trim().toLowerCase() || 'text/plain';
  let charset: string | undefined;
  for (const param of params) {
    const eq = param.indexOf('=');
    if (eq === -1) {
      continue;
    }
    const key = param.slice(0, eq).trim().toLowerCase();
    if (key === 'charset') {
      const value = param
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, '');
      if (value) {
        charset = value;
      }
      break;
    }
  }
  return { mime, ...(charset ? { charset } : {}) };
}

export function isSupportedContentType(header: string | null | undefined): boolean {
  const { mime } = parseContentTypeHeader(header);
  if (HTML_MIMES.has(mime) || DIRECT_TEXT_MIMES.has(mime)) {
    return true;
  }
  return (
    mime.startsWith('text/') ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml') ||
    mime === 'application/x-ndjson'
  );
}

function decodeText(bytes: Uint8Array, charset?: string): string {
  if (charset) {
    try {
      return new TextDecoder(charset, { fatal: false }).decode(bytes);
    } catch {
      // Fall back to UTF-8 for unknown or malformed charset labels.
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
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
  const title = cleanOptionalText(document.title);
  for (const node of document.querySelectorAll('script, style, noscript, svg, template')) {
    node.remove();
  }
  const root = document.querySelector('main, article') ?? document.body;
  const raw = root.textContent;
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
  return { content: lines.join('\n'), ...(title ? { title } : {}) };
}

export async function extractWebContent({
  bytes,
  contentTypeHeader,
  url,
}: {
  bytes: Uint8Array;
  contentTypeHeader: string | null | undefined;
  url: string;
}): Promise<ExtractedWebContent> {
  if (!isSupportedContentType(contentTypeHeader)) {
    const { mime } = parseContentTypeHeader(contentTypeHeader);
    throw new WebError(
      'WEB_UNSUPPORTED_CONTENT_TYPE',
      `Unsupported content type "${mime}"; web_fetch only reads text, HTML, Markdown, JSON, and XML pages.`,
    );
  }

  const { mime, charset } = parseContentTypeHeader(contentTypeHeader);
  const decoded = decodeText(bytes, charset);

  if (!HTML_MIMES.has(mime)) {
    return {
      contentType: mime,
      content: normalizeBlankLines(decoded),
    };
  }

  try {
    const doc = createLinkedomDocument(decoded, url);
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

    const fallback = extractFallbackPlainText(decoded);
    return {
      contentType: 'text/plain',
      sourceContentType: mime,
      content: fallback.content,
      ...((title ?? fallback.title) ? { title: title ?? fallback.title } : {}),
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    };
  } catch {
    const fallback = extractFallbackPlainText(decoded);
    return {
      contentType: 'text/plain',
      sourceContentType: mime,
      content: fallback.content,
      ...(fallback.title ? { title: fallback.title } : {}),
    };
  }
}
