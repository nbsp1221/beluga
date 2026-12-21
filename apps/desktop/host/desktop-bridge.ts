import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DESKTOP_EVENTS_PATH,
  DESKTOP_NOTIFICATION_MODE_PATH,
  DESKTOP_NOTIFY_PATH,
  type DesktopShellEvent,
  desktopNotificationModeSchema,
  desktopNotificationRequestSchema,
  desktopShellEventSchema,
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
