import htmlEncodingSniffer from 'html-encoding-sniffer';
import { WebError } from '../../contract.js';

export interface ExtractedWebContent {
  readonly contentType: string;
  readonly sourceContentType?: string;
  readonly content: string;
  readonly title?: string;
  readonly author?: string;
  readonly publishedAt?: string;
}

export interface ParsedContentType {
  readonly mime: string;
  readonly charset?: string;
}

const HTML_MIMES = new Set(['text/html', 'application/xhtml+xml']);
const XML_MIMES = new Set([
  'text/xml',
  'application/xml',
  'application/rss+xml',
  'application/atom+xml',
]);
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

export function isHtmlMime(mime: string): boolean {
  return HTML_MIMES.has(mime);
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

function sniffBomEncoding(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return 'utf-8';
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return 'utf-16be';
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return 'utf-16le';
  }
  return undefined;
}

export function decodeDirectText(bytes: Uint8Array, mime: string, charset?: string): string {
  const encoding =
    XML_MIMES.has(mime) || mime.endsWith('+xml')
      ? htmlEncodingSniffer(bytes, {
          xml: true,
          ...(charset ? { transportLayerEncodingLabel: charset } : {}),
          defaultEncoding: 'UTF-8',
        })
      : (sniffBomEncoding(bytes) ?? charset ?? 'utf-8');

  try {
    return new TextDecoder(encoding, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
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
  if (!isHtmlMime(mime)) {
    return {
      contentType: mime,
      content: decodeDirectText(bytes, mime, charset),
    };
  }

  const { extractHtmlContent } = await import('./extract-html.js');
  return extractHtmlContent({ bytes, mime, ...(charset ? { charset } : {}), url });
}
