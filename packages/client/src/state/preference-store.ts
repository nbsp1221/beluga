import {
  isLocalPreferenceEvent,
  readPreference,
  subscribePreferenceStorage,
  writePreference,
} from '@workspace/ui/lib/browser-storage';
import { useSyncExternalStore } from 'react';

export interface PreferenceStore<T> {
  get: () => T;
  set: (value: T) => void;
  subscribe: (listener: () => void) => () => void;
  useValue: () => T;
}

export function createPreferenceStore<T>({
  key,
  fallback,
  parse,
  serialize,
}: {
  key: string;
  fallback: T;
  parse: (raw: string | null) => T;
  serialize: (value: T) => string;
}): PreferenceStore<T> {
  const listeners = new Set<() => void>();
  let memoryValue: T = parse(readPreference(key));
  let usesBackingStore = true;

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  subscribePreferenceStorage(() => {
    usesBackingStore = true;
    memoryValue = parse(readPreference(key));
    notify();
  });

  const get = (): T => (usesBackingStore ? parse(readPreference(key)) : memoryValue);

  const onStorage = (event: StorageEvent) => {
    if (isLocalPreferenceEvent(event, key)) {
      usesBackingStore = true;
      memoryValue = parse(event.newValue);
      notify();
    }
  };

  const subscribe = (listener: () => void) => {
    const first = listeners.size === 0;
    listeners.add(listener);
    if (first && typeof window !== 'undefined') {
      window.addEventListener('storage', onStorage);
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage);
      }
    };
  };

  const set = (value: T) => {
    const previous = get();
    const serialized = serialize(value);
    writePreference(key, serialized);
    const persisted = readPreference(key);
    usesBackingStore = persisted === serialized;
    memoryValue = value;
    if (!Object.is(previous, value)) {
      notify();
    }
  };

  return {
    get,
    set,
    subscribe,
    useValue: () => useSyncExternalStore(subscribe, get, () => fallback),
  };
}
