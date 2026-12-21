import {
  DESKTOP_DYNAMIC_WORKSPACE_PREFERENCE_PREFIX,
  DESKTOP_PREFERENCES_PATH,
  isValidDesktopPreferenceEntry,
} from '@workspace/protocol/host';
import { configurePreferenceStorage } from '@workspace/ui/lib/browser-storage';

export async function hydrateDesktopPreferences(): Promise<() => void> {
  const cache = new Map<string, string>();
  const synced = new Map<string, string>();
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
            synced.set(key, value);
          }
        }
      }
    }
  } catch {
    // Fall back to empty in-memory cache so startup never blocks on preferences I/O.
  }

  const dirty = new Map<string, string>();
  const failed = new Map<string, string>();
  const lifetime = new AbortController();
  let flushing = false;

  const isDisposed = () => lifetime.signal.aborted;

  const isMostRecentDynamicKey = (targetKey: string) => {
    let lastDynamic: string | undefined;
    for (const entryKey of cache.keys()) {
      if (entryKey.startsWith(DESKTOP_DYNAMIC_WORKSPACE_PREFERENCE_PREFIX)) {
        lastDynamic = entryKey;
      }
    }
    return lastDynamic === targetKey;
  };

  const flush = async () => {
    if (flushing || isDisposed()) {
      return;
    }
    flushing = true;
    try {
      while (!isDisposed() && dirty.size > 0) {
        const entry = dirty.entries().next().value;
        if (!entry) {
          break;
        }
        const [key, value] = entry;
        dirty.delete(key);
        let saved = false;
        try {
          const response = await fetch(DESKTOP_PREFERENCES_PATH, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key, value }),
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
          synced.set(key, value);
          failed.delete(key);
        } else if (!dirty.has(key)) {
          // Retain failed writes for the next flush without spinning in a retry loop.
          failed.set(key, value);
        }
      }
    } finally {
      flushing = false;
      if (!isDisposed() && dirty.size > 0) {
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
      const isDynamic = key.startsWith(DESKTOP_DYNAMIC_WORKSPACE_PREFERENCE_PREFIX);
      const alreadySynced =
        cache.get(key) === value && synced.get(key) === value && !failed.has(key);
      if (alreadySynced && (!isDynamic || isMostRecentDynamicKey(key))) {
        return;
      }
      cache.delete(key);
      cache.set(key, value);
      for (const [failedKey, failedValue] of failed) {
        if (failedKey !== key && !dirty.has(failedKey)) {
          dirty.set(failedKey, failedValue);
        }
      }
      failed.clear();
      dirty.delete(key);
      dirty.set(key, value);
      void flush();
    },
  });

  return () => {
    lifetime.abort();
    dirty.clear();
    failed.clear();
    configurePreferenceStorage(undefined);
  };
}
