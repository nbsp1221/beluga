import { createPreferenceStore } from '../../../state/preference-store.js';

export type BusySendBehavior = 'queue' | 'stop-and-send';

const store = createPreferenceStore<BusySendBehavior>({
  key: 'beluga:busy-send-behavior',
  fallback: 'queue',
  parse: (raw) => (raw === 'stop-and-send' ? 'stop-and-send' : 'queue'),
  serialize: (value) => value,
});

export const getBusySendBehavior = store.get;
export const setBusySendBehavior = store.set;
export const subscribeBusySendBehavior = store.subscribe;
export const useBusySendBehavior = store.useValue;
