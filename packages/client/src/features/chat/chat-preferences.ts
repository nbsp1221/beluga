import { createPreferenceStore } from '../../state/preference-store.js';

export type ChatFontSize = 'small' | 'default' | 'large';
export type WorkDetailsMode = 'compact' | 'standard' | 'detailed';
export type WorkCollapseMode = 'after-turn' | 'never' | 'always';

export const chatFontSizeLabels: Record<ChatFontSize, string> = {
  small: 'Small',
  default: 'Default',
  large: 'Large',
};

export const workDetailsLabels: Record<WorkDetailsMode, string> = {
  compact: 'Compact',
  standard: 'Standard',
  detailed: 'Detailed',
};

export const workCollapseLabels: Record<WorkCollapseMode, string> = {
  'after-turn': 'After turn completes',
  'never': 'Keep open',
  'always': 'Always collapsed',
};

const chatFontSizeStore = createPreferenceStore<ChatFontSize>({
  key: 'beluga:chat-font-size',
  fallback: 'default',
  parse: (raw) => (raw === 'small' || raw === 'large' ? raw : 'default'),
  serialize: (value) => value,
});

const workDetailsStore = createPreferenceStore<WorkDetailsMode>({
  key: 'beluga:work-details',
  fallback: 'standard',
  parse: (raw) => (raw === 'compact' || raw === 'detailed' ? raw : 'standard'),
  serialize: (value) => value,
});

const workCollapseStore = createPreferenceStore<WorkCollapseMode>({
  key: 'beluga:work-collapse',
  fallback: 'after-turn',
  parse: (raw) => (raw === 'never' || raw === 'always' ? raw : 'after-turn'),
  serialize: (value) => value,
});

export const readChatFontSize = chatFontSizeStore.get;
export const setChatFontSize = chatFontSizeStore.set;
export const useChatFontSize = chatFontSizeStore.useValue;

export const readWorkDetails = workDetailsStore.get;
export const setWorkDetails = workDetailsStore.set;
export const useWorkDetails = workDetailsStore.useValue;

export const readWorkCollapse = workCollapseStore.get;
export const setWorkCollapse = workCollapseStore.set;
export const useWorkCollapse = workCollapseStore.useValue;
