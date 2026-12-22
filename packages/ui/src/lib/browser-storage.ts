export interface PreferenceStorageAdapter {
  read(key: string): string | null;
  write(key: string, value: string): void;
}

let adapter: PreferenceStorageAdapter | undefined;
const listeners = new Set<() => void>();

export function configurePreferenceStorage(next?: PreferenceStorageAdapter): void {
  adapter = next;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribePreferenceStorage(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readPreference(key: string): string | null {
  if (adapter) {
    return adapter.read(key);
  }
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePreference(key: string, value: string): void {
  if (adapter) {
    adapter.write(key, value);
    return;
  }
  try {
    if (window.localStorage.getItem(key) === value) {
      return;
    }
    window.localStorage.setItem(key, value);
  } catch {
    // Preferences remain available in memory when storage is blocked or full.
  }
}

export function isLocalPreferenceEvent(event: StorageEvent, key: string): boolean {
  if (adapter) {
    return false;
  }
  try {
    return event.key === key && event.storageArea === window.localStorage;
  } catch {
    return false;
  }
}
