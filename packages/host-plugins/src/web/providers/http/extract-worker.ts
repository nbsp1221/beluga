import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { ExtractHtmlInput, ExtractHtmlOutput } from './extract-html.js';

type WorkerResponse =
  | { readonly ok: true; readonly result: ExtractHtmlOutput }
  | { readonly ok: false; readonly message: string };

type ExtractHtmlFn = (input: ExtractHtmlInput) => Promise<ExtractHtmlOutput>;

function isBelugaExtractWorkerData(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'belugaHttpExtractWorker' in value &&
    value.belugaHttpExtractWorker === true
  );
}

const EXTRACT_HTML_URL = new URL(
  import.meta.url.endsWith('.ts') ? './extract-html.ts' : './extract-html.js',
  import.meta.url,
).href;

let cachedExtractFn: Promise<ExtractHtmlFn> | undefined;

function isExtractHtmlModule(value: unknown): value is { extractHtmlContent: ExtractHtmlFn } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'extractHtmlContent' in value &&
    typeof value.extractHtmlContent === 'function'
  );
}

function loadExtractHtml(): Promise<ExtractHtmlFn> {
  if (!cachedExtractFn) {
    cachedExtractFn = import(EXTRACT_HTML_URL).then((loaded: unknown) => {
      if (isExtractHtmlModule(loaded)) {
        return loaded.extractHtmlContent;
      }
      throw new Error('Failed to load HTML extraction module.');
    });
  }
  return cachedExtractFn;
}

if (!isMainThread && parentPort && isBelugaExtractWorkerData(workerData)) {
  const port = parentPort;
  port.on('message', (payload: ExtractHtmlInput) => {
    void loadExtractHtml()
      .then((extractHtmlContent) => extractHtmlContent(payload))
      .then(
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
