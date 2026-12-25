import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DESKTOP_DRAFTS_PATH,
  DESKTOP_DYNAMIC_WORKSPACE_PREFERENCE_PREFIX,
  DESKTOP_EVENTS_PATH,
  DESKTOP_MAX_DRAFTS,
  DESKTOP_MAX_WORKSPACE_PREFERENCES,
  DESKTOP_NOTIFICATION_MODE_PATH,
  DESKTOP_NOTIFY_PATH,
  DESKTOP_PREFERENCES_PATH,
  type DesktopDraftValue,
  type DesktopShellEvent,
  desktopDraftKeySchema,
  desktopDraftPatchSchema,
  desktopDraftValueSchema,
  desktopNotificationModeSchema,
  desktopNotificationRequestSchema,
  desktopPreferencePatchSchema,
  desktopShellEventSchema,
  isValidDesktopPreferenceEntry,
} from '@workspace/protocol/host';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { writeDesktopJson } from './desktop-storage.js';

export interface DesktopNotifyMessage {
  type: 'notify';
  id: number;
  title: string;
  body: string;
  hostId: string;
  sessionId: string;
}

const maxNotificationId = 2_000_000_000;
const notifyWindowMs = 10_000;
const maxNotifiesPerWindow = 10;
const draftsFile = 'desktop-drafts.json';

function evictDesktopDrafts(map: Map<string, DesktopDraftValue>) {
  if (map.size <= DESKTOP_MAX_DRAFTS) {
    return;
  }
  const ordered = [...map.entries()].sort((left, right) => left[1].updatedAt - right[1].updatedAt);
  const removeCount = ordered.length - DESKTOP_MAX_DRAFTS;
  for (let index = 0; index < removeCount; index += 1) {
    map.delete(ordered[index][0]);
  }
}

function readDesktopDraftsOrEmpty(dataDir: string): Map<string, DesktopDraftValue> {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(dataDir, draftsFile), 'utf8'));
    const loaded = new Map<string, DesktopDraftValue>();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw)) {
        if (!desktopDraftKeySchema.safeParse(key).success) {
          continue;
        }
        const parsed = desktopDraftValueSchema.safeParse(value);
        if (parsed.success) {
          loaded.set(key, parsed.data);
        }
      }
    }
    evictDesktopDrafts(loaded);
    return loaded;
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error instanceof Error && 'code' in error && error.code === 'ENOENT')
    ) {
      return new Map();
    }
    throw error;
  }
}

function mountDesktopDraftRoutes(app: Hono, dataDir: string) {
  app.get(DESKTOP_DRAFTS_PATH, (c) => {
    try {
      return c.json(Object.fromEntries(readDesktopDraftsOrEmpty(dataDir)));
    } catch {
      return c.json({ error: 'Could not read desktop drafts.' }, 500);
    }
  });

  app.patch(DESKTOP_DRAFTS_PATH, bodyLimit({ maxSize: 512 * 1024 }), async (c) => {
    const patch = desktopDraftPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!patch.success) {
      return c.json({ error: 'Invalid draft update.' }, 400);
    }
    try {
      const current = readDesktopDraftsOrEmpty(dataDir);
      for (const entry of patch.data.entries) {
        if (entry.text === null || entry.text.length === 0) {
          current.delete(entry.key);
          continue;
        }
        current.delete(entry.key);
        current.set(entry.key, {
          text: entry.text,
          updatedAt: entry.updatedAt ?? Date.now(),
        });
      }
      evictDesktopDrafts(current);
      writeDesktopJson(dataDir, draftsFile, Object.fromEntries(current));
      return c.json({ ok: true });
    } catch {
      return c.json({ error: 'Could not save desktop drafts.' }, 500);
    }
  });
}

export function parseShellCommand(line: string): DesktopShellEvent | undefined {
  if (!line.startsWith('{')) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = desktopShellEventSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function createDesktopBridge({
  dataDir,
  localOrigin,
  authenticate,
  emitNotify,
  signal,
}: {
  dataDir: string;
  localOrigin: string;
  authenticate: (request: Request) => boolean | Promise<boolean>;
  emitNotify: (message: DesktopNotifyMessage) => Promise<void>;
  signal: AbortSignal;
}) {
  const events = new EventEmitter().setMaxListeners(0);
  const recentTimestamps: number[] = [];
  let nextId = 1;

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (!(await authenticate(c.req.raw))) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (c.req.method !== 'GET' && c.req.header('Origin') !== localOrigin) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    await next();
  });

  const preferenceFile = 'desktop-notifications.json';
  const clientPreferencesFile = 'desktop-preferences.json';

  function loadClientPreferences(): Map<string, string> {
    const raw: unknown = JSON.parse(readFileSync(join(dataDir, clientPreferencesFile), 'utf8'));
    const loaded = new Map<string, string>();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw)) {
        if (typeof value === 'string' && isValidDesktopPreferenceEntry(key, value)) {
          loaded.set(key, value);
        }
      }
    }
    return loaded;
  }

  function readClientPreferencesOrEmpty(): Map<string, string> {
    try {
      return loadClientPreferences();
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      ) {
        return new Map();
      }
      throw error;
    }
  }

  app.get(DESKTOP_PREFERENCES_PATH, (c) => {
    try {
      return c.json(Object.fromEntries(readClientPreferencesOrEmpty()));
    } catch {
      return c.json({ error: 'Could not read desktop preferences.' }, 500);
    }
  });
  app.patch(DESKTOP_PREFERENCES_PATH, bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const patch = desktopPreferencePatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!patch.success) {
      return c.json({ error: 'Invalid preference update.' }, 400);
    }
    try {
      const current = readClientPreferencesOrEmpty();
      let touchedDynamic = false;
      for (const { key, value } of patch.data.entries) {
        current.delete(key);
        current.set(key, value);
        if (key.startsWith(DESKTOP_DYNAMIC_WORKSPACE_PREFERENCE_PREFIX)) {
          touchedDynamic = true;
        }
      }
      if (touchedDynamic) {
        const dynamicKeys = [...current.keys()].filter((item) =>
          item.startsWith(DESKTOP_DYNAMIC_WORKSPACE_PREFERENCE_PREFIX),
        );
        while (dynamicKeys.length > DESKTOP_MAX_WORKSPACE_PREFERENCES) {
          const oldest = dynamicKeys.shift();
          if (oldest) {
            current.delete(oldest);
          }
        }
      }
      writeDesktopJson(dataDir, clientPreferencesFile, Object.fromEntries(current));
      return c.json(patch.data);
    } catch {
      return c.json({ error: 'Could not save desktop preferences.' }, 500);
    }
  });

  mountDesktopDraftRoutes(app, dataDir);

  app.get(DESKTOP_NOTIFICATION_MODE_PATH, (c) => {
    try {
      const value: unknown = JSON.parse(readFileSync(join(dataDir, preferenceFile), 'utf8'));
      // A corrupt preference may have been an opt-out. Only a new selection repairs it.
      return c.json(desktopNotificationModeSchema.safeParse(value).data ?? null);
    } catch (error) {
      if (error instanceof SyntaxError) {
        return c.json(null);
      }
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return c.json('unfocused');
      }
      return c.json({ error: 'Could not read notification settings.' }, 500);
    }
  });
  app.put(DESKTOP_NOTIFICATION_MODE_PATH, bodyLimit({ maxSize: 128 }), async (c) => {
    const mode = desktopNotificationModeSchema.safeParse(await c.req.json().catch(() => null));
    if (!mode.success) {
      return c.json({ error: 'Invalid notification mode.' }, 400);
    }
    try {
      writeDesktopJson(dataDir, preferenceFile, mode.data);
      return c.json(mode.data);
    } catch {
      return c.json({ error: 'Could not save notification settings.' }, 500);
    }
  });

  app.post(DESKTOP_NOTIFY_PATH, bodyLimit({ maxSize: 4096 }), async (c) => {
    const parsed = desktopNotificationRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Invalid notification payload.' }, 400);
    }

    const now = Date.now();
    while (recentTimestamps.length > 0 && now - recentTimestamps[0] >= notifyWindowMs) {
      recentTimestamps.shift();
    }
    if (recentTimestamps.length >= maxNotifiesPerWindow) {
      return c.json({ error: 'Notification rate limit exceeded.' }, 429);
    }
    recentTimestamps.push(now);

    const id = nextId;
    nextId = nextId >= maxNotificationId ? 1 : nextId + 1;
    await emitNotify({
      type: 'notify',
      id,
      title: parsed.data.title,
      body: parsed.data.body,
      hostId: parsed.data.hostId,
      sessionId: parsed.data.sessionId,
    });
    return c.json({ id }, 202);
  });

  app.get(DESKTOP_EVENTS_PATH, (c) => {
    const response = streamSSE(c, async (stream) => {
      const disconnected = new AbortController();
      stream.onAbort(() => disconnected.abort());
      const combined = AbortSignal.any([c.req.raw.signal, disconnected.signal, signal]);

      const isAborted = () => combined.aborted;

      const queue: DesktopShellEvent[] = [];

      const onEvent = (event: DesktopShellEvent) => {
        queue.push(event);
      };

      events.on('shell', onEvent);
      try {
        await stream.write(': connected\n\n');
        while (!isAborted()) {
          while (queue.length > 0 && !isAborted()) {
            const event = queue.shift();
            if (event) {
              await stream.writeSSE({ data: JSON.stringify(event) });
            }
          }
          if (isAborted()) {
            break;
          }
          const idle = AbortSignal.timeout(15_000);
          await once(events, 'shell', { signal: AbortSignal.any([combined, idle]) }).catch(
            async (error: unknown) => {
              if (isAborted()) {
                return;
              }
              if (!idle.aborted) {
                throw error;
              }
              await stream.write(': keep-alive\n\n');
            },
          );
        }
      } finally {
        events.off('shell', onEvent);
      }
    });
    response.headers.set('Cache-Control', 'no-store, no-transform');
    return response;
  });

  return {
    handle(request: Request) {
      const { pathname } = new URL(request.url);
      if (
        pathname === DESKTOP_NOTIFICATION_MODE_PATH ||
        pathname === DESKTOP_PREFERENCES_PATH ||
        pathname === DESKTOP_DRAFTS_PATH ||
        pathname === DESKTOP_NOTIFY_PATH ||
        pathname === DESKTOP_EVENTS_PATH
      ) {
        return app.fetch(request);
      }
    },
    dispatchShellEvent(event: DesktopShellEvent) {
      events.emit('shell', event);
    },
  };
}
