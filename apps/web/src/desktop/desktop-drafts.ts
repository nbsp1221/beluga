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

interface RevisionedEntry {
  readonly entry: DesktopDraftPatchEntry;
  readonly rev: number;
}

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

function chunkItems(items: readonly RevisionedEntry[], maxBytes: number): RevisionedEntry[][] {
  const chunks: RevisionedEntry[][] = [];
  let current: RevisionedEntry[] = [];
  let currentBytes = 16;

  for (const item of items) {
    const entryBytes = utf8Encoder.encode(JSON.stringify(item.entry)).byteLength + 1;
    if (current.length > 0 && currentBytes + entryBytes > maxBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 16;
    }
    current.push(item);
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
  items: readonly RevisionedEntry[],
  maxBytes: number,
): { items: RevisionedEntry[]; body: string; bytes: number } {
  const packed: RevisionedEntry[] = [];
  let body = '';
  let bytes = 0;

  for (const item of items) {
    if (packed.length >= DESKTOP_MAX_DRAFTS) {
      break;
    }
    const candidate = [...packed, item];
    const candidateBody = JSON.stringify({ entries: candidate.map((value) => value.entry) });
    const candidateBytes = utf8Encoder.encode(candidateBody).byteLength;
    if (candidateBytes > maxBytes) {
      continue;
    }
    packed.push(item);
    body = candidateBody;
    bytes = candidateBytes;
  }

  return { items: packed, body, bytes };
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

  let nextRev = 0;
  const latestRev = new Map<string, number>();
  const ackedRev = new Map<string, number>();
  const pending = new Map<string, RevisionedEntry>();
  const failed = new Map<string, RevisionedEntry>();
  const inFlight = new Map<string, RevisionedEntry>();
  const keepaliveInFlight = new Map<string, RevisionedEntry>();
  let keepaliveInFlightBytes = 0;
  const lifetime = new AbortController();
  let flushing = false;

  const isDisposed = () => lifetime.signal.aborted;

  const isCurrentUnacked = (item: RevisionedEntry): boolean =>
    item.rev === latestRev.get(item.entry.key) && item.rev > (ackedRev.get(item.entry.key) ?? 0);

  const markAcked = (items: readonly RevisionedEntry[]) => {
    for (const item of items) {
      const key = item.entry.key;
      ackedRev.set(key, Math.max(ackedRev.get(key) ?? 0, item.rev));
      if ((failed.get(key)?.rev ?? 0) <= item.rev) {
        failed.delete(key);
      }
    }
  };

  const markFailed = (items: readonly RevisionedEntry[]) => {
    if (isDisposed()) {
      return;
    }
    for (const item of items) {
      if (isCurrentUnacked(item) && !pending.has(item.entry.key)) {
        failed.set(item.entry.key, item);
      }
    }
  };

  const flushKeepalive = () => {
    const merged = new Map<string, RevisionedEntry>();

    const consider = (item: RevisionedEntry) => {
      if (!isCurrentUnacked(item)) {
        return;
      }
      const key = item.entry.key;
      if ((keepaliveInFlight.get(key)?.rev ?? 0) >= item.rev) {
        return;
      }
      const existing = merged.get(key);
      if (!existing || item.rev > existing.rev) {
        merged.set(key, item);
      }
    };

    for (const item of failed.values()) {
      consider(item);
    }
    for (const item of inFlight.values()) {
      consider(item);
    }
    for (const item of pending.values()) {
      consider(item);
    }
    if (merged.size === 0) {
      return;
    }
    const remainingBudget = Math.max(0, KEEPALIVE_AGGREGATE_MAX_BYTES - keepaliveInFlightBytes);
    if (remainingBudget === 0) {
      return;
    }
    const sorted = [...merged.values()].sort((left, right) => {
      const timeDiff =
        (right.entry.updatedAt ?? Number.MAX_SAFE_INTEGER) -
        (left.entry.updatedAt ?? Number.MAX_SAFE_INTEGER);
      return timeDiff !== 0 ? timeDiff : right.rev - left.rev;
    });
    const { items, body, bytes } = packSingleKeepalivePayload(sorted, remainingBudget);
    if (items.length === 0) {
      return;
    }
    for (const item of items) {
      const key = item.entry.key;
      if (pending.get(key)?.rev === item.rev) {
        pending.delete(key);
      }
      if (failed.get(key)?.rev === item.rev) {
        failed.delete(key);
      }
      keepaliveInFlight.set(key, item);
    }
    keepaliveInFlightBytes += bytes;
    void fetch(DESKTOP_DRAFTS_PATH, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    })
      .then((response) => {
        if (response.ok) {
          markAcked(items);
        } else {
          markFailed(items);
        }
      })
      .catch(() => {
        markFailed(items);
      })
      .finally(() => {
        keepaliveInFlightBytes = Math.max(0, keepaliveInFlightBytes - bytes);
        for (const item of items) {
          if (keepaliveInFlight.get(item.entry.key)?.rev === item.rev) {
            keepaliveInFlight.delete(item.entry.key);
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
        const batch = [...pending.values()].filter(isCurrentUnacked);
        pending.clear();
        for (const chunk of chunkItems(batch, NORMAL_MAX_BYTES)) {
          const activeChunk = chunk.filter(isCurrentUnacked);
          if (activeChunk.length === 0) {
            continue;
          }
          for (const item of activeChunk) {
            inFlight.set(item.entry.key, item);
          }
          let saved = false;
          try {
            const response = await fetch(DESKTOP_DRAFTS_PATH, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ entries: activeChunk.map((item) => item.entry) }),
              signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]),
            });
            saved = response.ok;
          } catch {
            saved = false;
          } finally {
            for (const item of activeChunk) {
              if (inFlight.get(item.entry.key)?.rev === item.rev) {
                inFlight.delete(item.entry.key);
              }
            }
          }
          if (saved) {
            markAcked(activeChunk);
          } else {
            markFailed(activeChunk);
          }
          if (isDisposed()) {
            break;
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
      for (const [key, item] of failed) {
        if (isCurrentUnacked(item) && !pending.has(key)) {
          pending.set(key, item);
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
      for (const [key, item] of failed) {
        if (isCurrentUnacked(item) && !pending.has(key)) {
          pending.set(key, item);
        }
      }
      failed.clear();

      for (const raw of entries) {
        if (!desktopDraftKeySchema.safeParse(raw.key).success) {
          continue;
        }
        const rev = ++nextRev;
        latestRev.set(raw.key, rev);
        failed.delete(raw.key);
        if (raw.text === null || raw.text.length === 0) {
          cache.delete(raw.key);
          pending.set(raw.key, { entry: { key: raw.key, text: null }, rev });
          continue;
        }
        const text = truncateUtf8(raw.text, DESKTOP_DRAFT_MAX_BYTES);
        if (text.length === 0) {
          cache.delete(raw.key);
          pending.set(raw.key, { entry: { key: raw.key, text: null }, rev });
          continue;
        }
        const updatedAt = raw.updatedAt ?? Date.now();
        cache.delete(raw.key);
        cache.set(raw.key, { text, updatedAt });
        pending.set(raw.key, { entry: { key: raw.key, text, updatedAt }, rev });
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
