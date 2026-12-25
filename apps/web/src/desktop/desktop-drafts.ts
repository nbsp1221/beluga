import { configureDraftStorage } from '@workspace/client/conversation';
import {
  DESKTOP_DRAFTS_PATH,
  DESKTOP_DRAFT_MAX_BYTES,
  DESKTOP_MAX_DRAFTS,
  type DesktopDraftPatchEntry,
  type DesktopDraftValue,
  desktopDraftKeySchema,
  desktopDraftValueSchema,
  truncateUtf8,
} from '@workspace/protocol/host';

// Chromium enforces a 64 KiB aggregate body limit across all in-flight keepalive requests.
const KEEPALIVE_AGGREGATE_MAX_BYTES = 60_000;
const NORMAL_MAX_BYTES = 256 * 1024;
const utf8Encoder = new TextEncoder();

function evictDraftCache(cache: Map<string, DesktopDraftValue>) {
  if (cache.size <= DESKTOP_MAX_DRAFTS) {
    return;
  }
  const ordered = [...cache.entries()].sort(
    (left, right) => left[1].updatedAt - right[1].updatedAt,
  );
  const removeCount = ordered.length - DESKTOP_MAX_DRAFTS;
  for (let index = 0; index < removeCount; index += 1) {
    cache.delete(ordered[index][0]);
  }
}

function samePatchEntry(
  left: DesktopDraftPatchEntry | undefined,
  right: DesktopDraftPatchEntry,
): boolean {
  return Boolean(left && left.text === right.text && left.updatedAt === right.updatedAt);
}

function chunkEntries(
  entries: readonly DesktopDraftPatchEntry[],
  maxBytes: number,
): DesktopDraftPatchEntry[][] {
  const chunks: DesktopDraftPatchEntry[][] = [];
  let current: DesktopDraftPatchEntry[] = [];
  let currentBytes = 16;

  for (const entry of entries) {
    const entryBytes = utf8Encoder.encode(JSON.stringify(entry)).byteLength + 1;
    if (current.length > 0 && currentBytes + entryBytes > maxBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 16;
    }
    current.push(entry);
    currentBytes += entryBytes;
    if (current.length >= DESKTOP_MAX_DRAFTS) {
      chunks.push(current);
      current = [];
      currentBytes = 16;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function packSingleKeepalivePayload(
  entries: readonly DesktopDraftPatchEntry[],
  maxBytes: number,
): { entries: DesktopDraftPatchEntry[]; body: string; bytes: number } {
  const packed: DesktopDraftPatchEntry[] = [];
  let body = '';
  let bytes = 0;

  for (const entry of entries) {
    if (packed.length >= DESKTOP_MAX_DRAFTS) {
      break;
    }
    const candidate = [...packed, entry];
    const candidateBody = JSON.stringify({ entries: candidate });
    const candidateBytes = utf8Encoder.encode(candidateBody).byteLength;
    if (candidateBytes > maxBytes) {
      continue;
    }
    packed.push(entry);
    body = candidateBody;
    bytes = candidateBytes;
  }

  return { entries: packed, body, bytes };
}

export async function hydrateDesktopDrafts(): Promise<() => void> {
  const cache = new Map<string, DesktopDraftValue>();
  try {
    const response = await fetch(DESKTOP_DRAFTS_PATH, {
      signal: AbortSignal.timeout(3_000),
    });
    if (response.ok) {
      const data: unknown = await response.json().catch(() => null);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const [key, value] of Object.entries(data)) {
          if (!desktopDraftKeySchema.safeParse(key).success) {
            continue;
          }
          const parsed = desktopDraftValueSchema.safeParse(value);
          if (parsed.success) {
            cache.set(key, parsed.data);
          }
        }
      }
    }
  } catch {
    // Fall back to empty cache so desktop startup never blocks on draft I/O.
  }
  evictDraftCache(cache);

  const pending = new Map<string, DesktopDraftPatchEntry>();
  const failed = new Map<string, DesktopDraftPatchEntry>();
  const inFlight = new Map<string, DesktopDraftPatchEntry>();
  const keepaliveInFlight = new Map<string, DesktopDraftPatchEntry>();
  let keepaliveInFlightBytes = 0;
  const lifetime = new AbortController();
  let flushing = false;

  const isDisposed = () => lifetime.signal.aborted;

  const flushKeepalive = () => {
    const merged = new Map<string, DesktopDraftPatchEntry>(failed);
    for (const [key, entry] of inFlight) {
      merged.set(key, entry);
    }
    for (const [key, entry] of pending) {
      merged.set(key, entry);
    }
    for (const [key, entry] of merged) {
      if (samePatchEntry(keepaliveInFlight.get(key), entry)) {
        merged.delete(key);
      }
    }
    if (merged.size === 0) {
      return;
    }
    const remainingBudget = Math.max(0, KEEPALIVE_AGGREGATE_MAX_BYTES - keepaliveInFlightBytes);
    if (remainingBudget === 0) {
      return;
    }
    const sorted = [...merged.values()].sort(
      (left, right) =>
        (right.updatedAt ?? Number.MAX_SAFE_INTEGER) - (left.updatedAt ?? Number.MAX_SAFE_INTEGER),
    );
    const { entries, body, bytes } = packSingleKeepalivePayload(sorted, remainingBudget);
    if (entries.length === 0) {
      return;
    }
    for (const entry of entries) {
      if (samePatchEntry(pending.get(entry.key), entry)) {
        pending.delete(entry.key);
      }
      if (samePatchEntry(failed.get(entry.key), entry)) {
        failed.delete(entry.key);
      }
      keepaliveInFlight.set(entry.key, entry);
    }
    keepaliveInFlightBytes += bytes;
    void fetch(DESKTOP_DRAFTS_PATH, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    })
      .catch(() => undefined)
      .finally(() => {
        keepaliveInFlightBytes = Math.max(0, keepaliveInFlightBytes - bytes);
        for (const entry of entries) {
          if (samePatchEntry(keepaliveInFlight.get(entry.key), entry)) {
            keepaliveInFlight.delete(entry.key);
          }
        }
      });
  };

  const flush = async () => {
    if (flushing || isDisposed()) {
      return;
    }
    flushing = true;
    try {
      while (!isDisposed() && pending.size > 0) {
        const batch = [...pending.values()];
        pending.clear();
        for (const chunk of chunkEntries(batch, NORMAL_MAX_BYTES)) {
          for (const entry of chunk) {
            inFlight.set(entry.key, entry);
          }
          let saved = false;
          try {
            const response = await fetch(DESKTOP_DRAFTS_PATH, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ entries: chunk }),
              signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]),
            });
            saved = response.ok;
          } catch {
            saved = false;
          } finally {
            for (const entry of chunk) {
              if (samePatchEntry(inFlight.get(entry.key), entry)) {
                inFlight.delete(entry.key);
              }
            }
          }
          if (isDisposed()) {
            break;
          }
          if (saved) {
            for (const entry of chunk) {
              if (!pending.has(entry.key)) {
                failed.delete(entry.key);
              }
            }
          } else {
            for (const entry of chunk) {
              if (!pending.has(entry.key)) {
                failed.set(entry.key, entry);
              }
            }
          }
        }
      }
    } finally {
      flushing = false;
      if (!isDisposed() && pending.size > 0) {
        void flush();
      }
    }
  };

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      for (const [key, entry] of failed) {
        if (!pending.has(key)) {
          pending.set(key, entry);
        }
      }
      failed.clear();
      void flush();
    }
  };

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  configureDraftStorage({
    readAll() {
      return cache;
    },
    patch(entries, options) {
      if (entries.length === 0 && !options?.keepalive) {
        return;
      }
      for (const [key, entry] of failed) {
        if (!pending.has(key)) {
          pending.set(key, entry);
        }
      }
      failed.clear();

      for (const raw of entries) {
        if (!desktopDraftKeySchema.safeParse(raw.key).success) {
          continue;
        }
        if (raw.text === null || raw.text.length === 0) {
          cache.delete(raw.key);
          pending.set(raw.key, { key: raw.key, text: null });
          continue;
        }
        const text = truncateUtf8(raw.text, DESKTOP_DRAFT_MAX_BYTES);
        if (text.length === 0) {
          cache.delete(raw.key);
          pending.set(raw.key, { key: raw.key, text: null });
          continue;
        }
        const updatedAt = raw.updatedAt ?? Date.now();
        cache.delete(raw.key);
        cache.set(raw.key, { text, updatedAt });
        pending.set(raw.key, { key: raw.key, text, updatedAt });
      }
      evictDraftCache(cache);
      if (options?.keepalive) {
        flushKeepalive();
      } else {
        void flush();
      }
    },
  });

  return () => {
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    flushKeepalive();
    lifetime.abort();
    pending.clear();
    failed.clear();
    inFlight.clear();
    configureDraftStorage(undefined);
  };
}
