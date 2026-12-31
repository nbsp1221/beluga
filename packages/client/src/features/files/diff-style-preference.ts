import { createPreferenceStore } from '../../state/preference-store.js';

export type DiffStyle = 'unified' | 'split';

export const diffStylePreference = createPreferenceStore<DiffStyle>({
  key: 'beluga:diff-style',
  fallback: 'unified',
  parse: (raw) => (raw === 'split' ? 'split' : 'unified'),
  serialize: (value) => value,
});
