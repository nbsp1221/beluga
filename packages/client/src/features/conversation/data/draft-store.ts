import {
  DESKTOP_DRAFT_MAX_CHARS,
  DESKTOP_MAX_DRAFTS,
  type DesktopDraftPatchEntry,
  type DesktopDraftValue,
  desktopDraftKeySchema,
  desktopDraftValueSchema,
} from '@workspace/protocol/host';

export const WEB_DRAFTS_STORAGE_KEY = 'beluga:drafts:v1';
const DRAFT_DEBOUNCE_MS = 300;

export interface DraftStorageAdapter {
  readAll(): ReadonlyMap<string, DesktopDraftValue>;
  patch(entries: readonly DesktopDraftPatchEntry[], options?: { keepalive?: boolean }): void;
}

let activeAdapter: DraftStorageAdapter | undefined;

export function configureDraftStorage(adapter?: DraftStorageAdapter): void {
  activeAdapter = adapter;
}

function normalizeScope(hostScope: string): string {
  const encoded = encodeURIComponent(hostScope.trim()).slice(0, 128);
  return encoded || 'local';
}

function clampDraftText(text: string): string {
  return text.length > DESKTOP_DRAFT_MAX_CHARS ? text.slice(0, DESKTOP_DRAFT_MAX_CHARS) : text;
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

export interface DraftPersistence {
  readSessionDraft(id: string): string;
  readWorkspaceDraft(workspaceId: string | null): string;
  setSessionDraft(id: string, text: string): void;
  setWorkspaceDraft(workspaceId: string | null, text: string): void;
  clearSessionDraft(id: string): void;
  clearWorkspaceDraft(workspaceId: string | null): void;
  flush(keepalive?: boolean): void;
}

export function createDraftPersistence(
  hostScope = 'local',
  signal?: AbortSignal,
): DraftPersistence {
  const scope = normalizeScope(hostScope);
  const pending = new Map<string, DesktopDraftPatchEntry>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const sessionKey = (id: string) => `${scope}:session:${encodeURIComponent(id)}`.slice(0, 256);

  const workspaceKey = (workspaceId: string | null) =>
    `${scope}:workspace:${encodeURIComponent(workspaceId ?? 'none')}`.slice(0, 256);

  const flush = (keepalive = false) => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pending.size === 0) {
      return;
    }
    const entries = [...pending.values()];
    pending.clear();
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

  const onPageHide = () => flush(true);

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', onPageHide);
  }
  signal?.addEventListener(
    'abort',
    () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pagehide', onPageHide);
      }
      flush(true);
    },
    { once: true },
  );

  return {
    readSessionDraft: (id) => readByKey(sessionKey(id)),
    readWorkspaceDraft: (workspaceId) => readByKey(workspaceKey(workspaceId)),
    setSessionDraft: (id, text) => writeByKey(sessionKey(id), text),
    setWorkspaceDraft: (workspaceId, text) => writeByKey(workspaceKey(workspaceId), text),
    clearSessionDraft: (id) => clearByKey(sessionKey(id)),
    clearWorkspaceDraft: (workspaceId) => clearByKey(workspaceKey(workspaceId)),
    flush,
  };
}
