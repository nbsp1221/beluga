import {
  DESKTOP_DRAFT_MAX_BYTES,
  DESKTOP_MAX_DRAFTS,
  type DesktopDraftPatchEntry,
  type DesktopDraftValue,
  desktopDraftKeySchema,
  desktopDraftValueSchema,
  truncateUtf8,
} from '@workspace/protocol/host';
import { v5 as uuidv5 } from 'uuid';

export const WEB_DRAFTS_STORAGE_KEY = 'beluga:drafts:v1';
const DRAFT_DEBOUNCE_MS = 300;
const DRAFT_SCOPE_NAMESPACE = 'a9e1a6a4-7b1f-4d2e-9c0c-3e8f6b5a4d2c';

export interface DraftStorageAdapter {
  readAll(): ReadonlyMap<string, DesktopDraftValue>;
  patch(entries: readonly DesktopDraftPatchEntry[], options?: { keepalive?: boolean }): void;
}

let activeAdapter: DraftStorageAdapter | undefined;
const pendingDrainCallbacks = new Set<() => DesktopDraftPatchEntry[]>();
let pageHideAttached = false;

function handleGlobalPageHide() {
  const combined: DesktopDraftPatchEntry[] = [];
  for (const drain of pendingDrainCallbacks) {
    combined.push(...drain());
  }
  currentAdapter().patch(combined, { keepalive: true });
}

function syncPageHideListener() {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return;
  }
  const shouldAttach = Boolean(activeAdapter) || pendingDrainCallbacks.size > 0;
  if (shouldAttach && !pageHideAttached) {
    window.addEventListener('pagehide', handleGlobalPageHide);
    pageHideAttached = true;
  } else if (!shouldAttach && pageHideAttached) {
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', handleGlobalPageHide);
    }
    pageHideAttached = false;
  }
}

export function configureDraftStorage(adapter?: DraftStorageAdapter): void {
  activeAdapter = adapter;
  syncPageHideListener();
}

function normalizeScope(hostScope: string): string {
  const trimmed = hostScope.trim();
  if (!trimmed || trimmed === 'local') {
    return 'local';
  }
  return `h_${uuidv5(trimmed, DRAFT_SCOPE_NAMESPACE)}`;
}

function clampDraftText(text: string): string {
  return truncateUtf8(text, DESKTOP_DRAFT_MAX_BYTES);
}

function evictDraftMap(map: Map<string, DesktopDraftValue>): void {
  if (map.size <= DESKTOP_MAX_DRAFTS) {
    return;
  }
  const ordered = [...map.entries()].sort((left, right) => left[1].updatedAt - right[1].updatedAt);
  const removeCount = ordered.length - DESKTOP_MAX_DRAFTS;
  for (let index = 0; index < removeCount; index += 1) {
    map.delete(ordered[index][0]);
  }
}

function readWebDrafts(): Map<string, DesktopDraftValue> {
  const map = new Map<string, DesktopDraftValue>();
  if (typeof window === 'undefined') {
    return map;
  }
  try {
    const raw = window.localStorage.getItem(WEB_DRAFTS_STORAGE_KEY);
    if (!raw) {
      return map;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return map;
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (!desktopDraftKeySchema.safeParse(key).success) {
        continue;
      }
      const checked = desktopDraftValueSchema.safeParse(value);
      if (checked.success) {
        map.set(key, checked.data);
      }
    }
    evictDraftMap(map);
  } catch {
    // Ignore storage read or parse errors so the app never blocks on localStorage.
  }
  return map;
}

function writeWebDrafts(entries: readonly DesktopDraftPatchEntry[]): void {
  if (typeof window === 'undefined' || entries.length === 0) {
    return;
  }
  try {
    const map = readWebDrafts();
    for (const entry of entries) {
      if (!desktopDraftKeySchema.safeParse(entry.key).success) {
        continue;
      }
      if (entry.text === null || entry.text.length === 0) {
        map.delete(entry.key);
        continue;
      }
      map.delete(entry.key);
      map.set(entry.key, {
        text: clampDraftText(entry.text),
        updatedAt: entry.updatedAt ?? Date.now(),
      });
    }
    evictDraftMap(map);
    if (map.size === 0) {
      window.localStorage.removeItem(WEB_DRAFTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(WEB_DRAFTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
    }
  } catch {
    // Ignore quota or privacy mode errors.
  }
}

const webDraftStorage: DraftStorageAdapter = {
  readAll: readWebDrafts,
  patch: writeWebDrafts,
};

function currentAdapter(): DraftStorageAdapter {
  return activeAdapter ?? webDraftStorage;
}

export interface DraftReader {
  readSessionDraft(id: string): string;
  readNewChatDraft(): string;
}

export interface DraftPersistence extends DraftReader {
  createReader(): DraftReader;
  setSessionDraft(id: string, text: string): void;
  setNewChatDraft(text: string): void;
  clearSessionDraft(id: string): void;
  clearNewChatDraft(): void;
  flush(keepalive?: boolean): void;
}

export function createDraftPersistence(
  hostScope = 'local',
  signal?: AbortSignal,
): DraftPersistence {
  const scope = normalizeScope(hostScope);
  const pending = new Map<string, DesktopDraftPatchEntry>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expectedNewChat: { text: string; updatedAt: number } | null = null;
  let lastWriteTimestamp = 0;

  const nextTimestamp = () => {
    const now = Date.now();
    lastWriteTimestamp = now > lastWriteTimestamp ? now : lastWriteTimestamp + 1;
    return lastWriteTimestamp;
  };

  const sessionKey = (id: string) => `${scope}:session:${encodeURIComponent(id)}`.slice(0, 256);

  const newChatKey = `${scope}:draft`;

  const drainPending = (): DesktopDraftPatchEntry[] => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pending.size === 0) {
      return [];
    }
    const entries = [...pending.values()];
    pending.clear();
    return entries;
  };

  const flush = (keepalive = false) => {
    const entries = drainPending();
    if (entries.length === 0) {
      return;
    }
    currentAdapter().patch(entries, keepalive ? { keepalive: true } : undefined);
  };

  const scheduleFlush = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      flush(false);
    }, DRAFT_DEBOUNCE_MS);
  };

  const readByKey = (key: string): string => {
    const queued = pending.get(key);
    if (queued) {
      return queued.text ?? '';
    }
    return currentAdapter().readAll().get(key)?.text ?? '';
  };

  const writeByKey = (key: string, text: string) => {
    if (!desktopDraftKeySchema.safeParse(key).success) {
      return;
    }
    if (text.length === 0) {
      clearByKey(key);
      return;
    }
    pending.set(key, {
      key,
      text: clampDraftText(text),
      updatedAt: Date.now(),
    });
    scheduleFlush();
  };

  const clearByKey = (key: string) => {
    if (!desktopDraftKeySchema.safeParse(key).success) {
      return;
    }
    pending.delete(key);
    currentAdapter().patch([{ key, text: null }]);
  };

  const readNewChat = (stored?: ReadonlyMap<string, DesktopDraftValue>): string => {
    const queued = pending.get(newChatKey);
    if (queued) {
      return queued.text ?? '';
    }
    const entry = (stored ?? currentAdapter().readAll()).get(newChatKey);
    if (entry) {
      expectedNewChat = { text: entry.text, updatedAt: entry.updatedAt };
      return entry.text;
    }
    expectedNewChat = null;
    return '';
  };

  const writeNewChat = (text: string) => {
    if (!desktopDraftKeySchema.safeParse(newChatKey).success) {
      return;
    }
    if (text.length === 0) {
      clearNewChat();
      return;
    }
    const clamped = clampDraftText(text);
    const updatedAt = nextTimestamp();
    expectedNewChat = { text: clamped, updatedAt };
    pending.set(newChatKey, {
      key: newChatKey,
      text: clamped,
      updatedAt,
    });
    scheduleFlush();
  };

  const clearNewChat = () => {
    if (!desktopDraftKeySchema.safeParse(newChatKey).success) {
      return;
    }
    pending.delete(newChatKey);
    const expected = expectedNewChat;
    expectedNewChat = null;
    if (!expected) {
      return;
    }
    const stored = currentAdapter().readAll().get(newChatKey);
    if (!stored) {
      return;
    }
    if (stored.text === expected.text && stored.updatedAt === expected.updatedAt) {
      currentAdapter().patch([{ key: newChatKey, text: null }]);
    }
  };

  pendingDrainCallbacks.add(drainPending);
  syncPageHideListener();
  signal?.addEventListener(
    'abort',
    () => {
      pendingDrainCallbacks.delete(drainPending);
      syncPageHideListener();
      flush(true);
    },
    { once: true },
  );

  return {
    createReader(): DraftReader {
      const stored = currentAdapter().readAll();

      const readFrom = (key: string): string => {
        const queued = pending.get(key);
        if (queued) {
          return queued.text ?? '';
        }
        return stored.get(key)?.text ?? '';
      };

      return {
        readSessionDraft: (id) => readFrom(sessionKey(id)),
        readNewChatDraft: () => readNewChat(stored),
      };
    },
    readSessionDraft: (id) => readByKey(sessionKey(id)),
    readNewChatDraft: () => readNewChat(),
    setSessionDraft: (id, text) => writeByKey(sessionKey(id), text),
    setNewChatDraft: (text) => writeNewChat(text),
    clearSessionDraft: (id) => clearByKey(sessionKey(id)),
    clearNewChatDraft: () => clearNewChat(),
    flush,
  };
}
