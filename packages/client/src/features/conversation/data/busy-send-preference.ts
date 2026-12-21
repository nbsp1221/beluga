import {
  readPreference,
  subscribePreferenceStorage,
  writePreference,
} from '@workspace/ui/lib/browser-storage';
import { useSyncExternalStore } from 'react';

export type BusySendBehavior = 'queue' | 'stop-and-send';

const STORAGE_KEY = 'beluga:busy-send-behavior';

const listeners = new Set<() => void>();

function parseBusySendBehavior(value: string | null): BusySendBehavior {
  return value === 'stop-and-send' ? 'stop-and-send' : 'queue';
}

let current: BusySendBehavior = parseBusySendBehavior(readPreference(STORAGE_KEY));

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

subscribePreferenceStorage(() => {
  const next = parseBusySendBehavior(readPreference(STORAGE_KEY));
  if (next !== current) {
    current = next;
    notify();
  }
});

export function getBusySendBehavior(): BusySendBehavior {
  return current;
}

export function setBusySendBehavior(next: BusySendBehavior) {
  if (next === current) {
    return;
  }
  current = next;
  writePreference(STORAGE_KEY, next);
  notify();
}

export function subscribeBusySendBehavior(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBusySendBehavior(): BusySendBehavior {
  return useSyncExternalStore<BusySendBehavior>(
    subscribeBusySendBehavior,
    getBusySendBehavior,
    () => 'queue',
  );
}
