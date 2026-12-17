import { createStore as createZustandStore } from 'zustand/vanilla';

export function createStore<T>(initial: T) {
  const store = createZustandStore<T>(() => initial);

  return {
    getSnapshot: () => store.getState(),
    subscribe(this: void, listener: () => void) {
      return store.subscribe(() => listener());
    },
    publish(this: void, next: T) {
      store.setState(next, true);
    },
  };
}

export interface ReadStore<T> {
  getSnapshot(this: void): T;
  subscribe(this: void, listener: () => void): () => void;
}

export function subscribeToEmptyStore() {
  return () => undefined;
}

export function getEmptySnapshot() {
  return undefined;
}
