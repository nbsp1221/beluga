import { configureDraftStorage } from '@workspace/client/conversation';
import {
  DESKTOP_DRAFTS_PATH,
  DESKTOP_DRAFT_MAX_CHARS,
  DESKTOP_MAX_DRAFTS,
  type DesktopDraftPatchEntry,
  type DesktopDraftValue,
  desktopDraftKeySchema,
  desktopDraftValueSchema,
} from '@workspace/protocol/host';

const KEEPALIVE_MAX_BYTES = 56 * 1024;
const NORMAL_MAX_BYTES = 256 * 1024;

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

function chunkEntries(
  entries: readonly DesktopDraftPatchEntry[],
  maxBytes: number,
): DesktopDraftPatchEntry[][] {
  const encoder = new TextEncoder();
  const chunks: DesktopDraftPatchEntry[][] = [];
  let current: DesktopDraftPatchEntry[] = [];
  let currentBytes = 16;

  for (const entry of entries) {
    const entryBytes = encoder.encode(JSON.stringify(entry)).byteLength + 1;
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
  const lifetime = new AbortController();
  let flushing = false;

  const isDisposed = () => lifetime.signal.aborted;

  const flushKeepalive = () => {
    const merged = new Map<string, DesktopDraftPatchEntry>(failed);
    for (const [key, entry] of pending) {
      merged.set(key, entry);
    }
    pending.clear();
    failed.clear();
    if (merged.size === 0) {
      return;
    }
    for (const chunk of chunkEntries([...merged.values()], KEEPALIVE_MAX_BYTES)) {
      void fetch(DESKTOP_DRAFTS_PATH, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: chunk }),
        keepalive: true,
      }).catch(() => undefined);
    }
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

  configureDraftStorage({
    readAll() {
      return cache;
    },
    patch(entries, options) {
      if (entries.length === 0) {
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
        const text =
          raw.text.length > DESKTOP_DRAFT_MAX_CHARS
            ? raw.text.slice(0, DESKTOP_DRAFT_MAX_CHARS)
            : raw.text;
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
    flushKeepalive();
    lifetime.abort();
    pending.clear();
    failed.clear();
    configureDraftStorage(undefined);
  };
}
