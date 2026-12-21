import { DESKTOP_PREFERENCES_PATH, isValidDesktopPreferenceEntry } from '@workspace/protocol/host';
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

  const dirty = new Map<string, string>();
  const lifetime = new AbortController();
  let flushing = false;

  const isDisposed = () => lifetime.signal.aborted;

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
        try {
          await fetch(DESKTOP_PREFERENCES_PATH, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key, value }),
            signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]),
          });
        } catch {
          // Keep the value in memory when persistence is temporarily unavailable.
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
      if (cache.get(key) === value) {
        return;
      }
      cache.set(key, value);
      dirty.set(key, value);
      void flush();
    },
  });

  return () => {
    lifetime.abort();
    dirty.clear();
    configurePreferenceStorage(undefined);
  };
}
