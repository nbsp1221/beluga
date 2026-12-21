import {
  DESKTOP_DYNAMIC_WORKSPACE_PREFERENCE_PREFIX,
  DESKTOP_MAX_WORKSPACE_PREFERENCES,
  DESKTOP_PREFERENCES_PATH,
  type DesktopPreferenceEntry,
  isValidDesktopPreferenceEntry,
} from '@workspace/protocol/host';
import { configurePreferenceStorage } from '@workspace/ui/lib/browser-storage';

export async function hydrateDesktopPreferences(): Promise<() => void> {
  const cache = new Map<string, string>();
  try {
    const response = await fetch(DESKTOP_PREFERENCES_PATH, {
      signal: AbortSignal.timeout(3_000),
    });
    if (response.ok) {
      const data: unknown = await response.json().catch(() => null);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        for (const [key, value] of Object.entries(data)) {
          if (typeof value === 'string' && isValidDesktopPreferenceEntry(key, value)) {
            cache.set(key, value);
          }
        }
      }
    }
  } catch {
    // Fall back to empty in-memory cache so startup never blocks on preferences I/O.
  }

  const pending = new Set<string>();
  const failed = new Set<string>();
  const lifetime = new AbortController();
  let flushing = false;

  const isDisposed = () => lifetime.signal.aborted;
  const isDynamicKey = (key: string) => key.startsWith(DESKTOP_DYNAMIC_WORKSPACE_PREFERENCE_PREFIX);

  const isMostRecentDynamicKey = (targetKey: string) => {
    let lastDynamic: string | undefined;
    for (const entryKey of cache.keys()) {
      if (isDynamicKey(entryKey)) {
        lastDynamic = entryKey;
      }
    }
    return lastDynamic === targetKey;
  };

  const evictDynamicOverflow = () => {
    const dynamicKeys = [...cache.keys()].filter(isDynamicKey);
    while (dynamicKeys.length > DESKTOP_MAX_WORKSPACE_PREFERENCES) {
      const oldest = dynamicKeys.shift();
      if (oldest) {
        cache.delete(oldest);
        pending.delete(oldest);
        failed.delete(oldest);
      }
    }
  };

  evictDynamicOverflow();

  const buildBatch = (keys: Set<string>): DesktopPreferenceEntry[] => {
    const entries: DesktopPreferenceEntry[] = [];
    let includeRemainingDynamic = false;
    for (const [key, value] of cache) {
      if (isDynamicKey(key)) {
        if (keys.has(key)) {
          includeRemainingDynamic = true;
        }
        if (includeRemainingDynamic) {
          entries.push({ key, value });
        }
      } else if (keys.has(key)) {
        entries.push({ key, value });
      }
    }
    return entries;
  };

  const flush = async () => {
    if (flushing || isDisposed()) {
      return;
    }
    flushing = true;
    try {
      while (!isDisposed() && pending.size > 0) {
        const batchKeys = new Set(pending);
        pending.clear();
        const entries = buildBatch(batchKeys);
        if (entries.length === 0) {
          continue;
        }
        let saved = false;
        try {
          const response = await fetch(DESKTOP_PREFERENCES_PATH, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ entries }),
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
          for (const entry of entries) {
            if (!pending.has(entry.key) && cache.get(entry.key) === entry.value) {
              failed.delete(entry.key);
            }
          }
        } else {
          // Retain only keys still in cache that were not superseded by a newer write.
          for (const key of batchKeys) {
            if (cache.has(key) && !pending.has(key)) {
              failed.add(key);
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

  configurePreferenceStorage({
    read(key) {
      return cache.get(key) ?? null;
    },
    write(key, value) {
      if (!isValidDesktopPreferenceEntry(key, value)) {
        return;
      }
      const isDynamic = isDynamicKey(key);
      const alreadyCurrent = cache.get(key) === value && !failed.has(key);
      if (alreadyCurrent && (!isDynamic || isMostRecentDynamicKey(key))) {
        return;
      }
      cache.delete(key);
      cache.set(key, value);
      evictDynamicOverflow();
      for (const failedKey of failed) {
        if (cache.has(failedKey)) {
          pending.add(failedKey);
        }
      }
      failed.clear();
      pending.add(key);
      void flush();
    },
  });

  return () => {
    lifetime.abort();
    pending.clear();
    failed.clear();
    configurePreferenceStorage(undefined);
  };
}
