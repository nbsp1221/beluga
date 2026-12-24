import { EventEmitter, once } from 'node:events';
import type { Hono } from 'hono';
import { observe } from '@flue/runtime';
import {
  type ConversationActivity,
  MANUAL_UNREAD_MARKER,
  acknowledgeConversationSchema,
  productRoutes,
} from '@workspace/protocol/host';
import { bodyLimit } from 'hono/body-limit';
import { type SSEStreamingApi, streamSSE } from 'hono/streaming';
import type { WorkspaceCatalog } from '../workspace/services.js';
import { primaryAgentName } from '../trajectory/contract.js';

const recentIdleLimit = 20;

export function observeConversationActivity(catalog: WorkspaceCatalog) {
  const running = new Map<string, { lastActivityAt: string; submissions: Set<string> }>();
  const recentFailures = new Map<string, string>();
  const changes = new EventEmitter().setMaxListeners(0);
  const lifetime = new AbortController();
  let current = JSON.stringify(snapshot());

  function recordFailure(sessionId: string, submissionId: string) {
    recentFailures.delete(sessionId);
    recentFailures.set(sessionId, submissionId);
    while (recentFailures.size > recentIdleLimit) {
      const oldest = recentFailures.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      recentFailures.delete(oldest);
    }
  }

  function snapshot(): ConversationActivity {
    for (const sessionId of recentFailures.keys()) {
      const session = catalog.findSession(sessionId);
      if (!session || session.archivedAt) {
        recentFailures.delete(sessionId);
      }
    }
    const activity: ConversationActivity = Object.fromEntries(
      catalog
        .listActivity([...running.keys()], recentIdleLimit)
        .map(({ sessionId, lastActivityAt, unreadCompletion }) => {
          const lastFailure = recentFailures.get(sessionId);
          return [
            sessionId,
            {
              running: false,
              lastActivityAt,
              unreadCompletion,
              ...(lastFailure ? { lastFailure } : {}),
            },
          ];
        }),
    );
    for (const [id, { lastActivityAt }] of running) {
      activity[id] = { ...activity[id], running: true, lastActivityAt };
    }
    return activity;
  }

  function publish() {
    const next = JSON.stringify(snapshot());
    if (next !== current) {
      current = next;
      changes.emit('change');
    }
  }

  const stopObserving = observe((event, { id }) => {
    if (
      (event.type !== 'submission_running' && event.type !== 'submission_settled') ||
      event.kind === 'dispatch' ||
      event.agentName !== primaryAgentName ||
      !event.submissionId ||
      event.taskId ||
      event.parentSession ||
      (event.harness && event.harness !== 'default') ||
      !catalog.findSession(id)
    ) {
      return;
    }

    if (event.type === 'submission_running') {
      recentFailures.delete(id);
      catalog.acknowledgeCompletion(id, MANUAL_UNREAD_MARKER);
      const submissions = running.get(id)?.submissions ?? new Set<string>();
      submissions.add(event.submissionId);
      running.set(id, { lastActivityAt: event.timestamp, submissions });
      catalog.recordActivity(id, event.timestamp);
    } else {
      const active = running.get(id);
      active?.submissions.delete(event.submissionId);
      if (active?.submissions.size === 0) {
        running.delete(id);
      }
      if (event.outcome === 'failed') {
        recordFailure(id, event.submissionId);
      } else if (event.outcome === 'completed') {
        recentFailures.delete(id);
      }
      catalog.recordActivity(
        id,
        event.timestamp,
        event.outcome === 'completed' ? event.submissionId : null,
      );
    }
    publish();
  });

  async function follow(stream: SSEStreamingApi, requestSignal: AbortSignal) {
    const disconnected = new AbortController();
    stream.onAbort(() => disconnected.abort());
    const signal = AbortSignal.any([requestSignal, disconnected.signal, lifetime.signal]);

    const abort = () => stream.abort();

    signal.addEventListener('abort', abort, { once: true });
    let sent: string | undefined;
    try {
      while (!signal.aborted) {
        if (sent !== current) {
          sent = current;
          await stream.writeSSE({ data: sent });
          continue;
        }

        // Wake on a state change. A comment keeps idle SSE connections open through proxies.
        const idle = AbortSignal.timeout(15_000);
        await once(changes, 'change', { signal: AbortSignal.any([signal, idle]) }).catch(
          async (error: unknown) => {
            if (signal.aborted) {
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
      signal.removeEventListener('abort', abort);
    }
  }

  return {
    dispose(this: void) {
      lifetime.abort();
      stopObserving();
    },
    isRunning(sessionId: string) {
      return running.has(sessionId);
    },
    refresh() {
      publish();
    },
    clearSession(sessionId: string) {
      recentFailures.delete(sessionId);
      publish();
    },
    mountRoutes(app: Hono) {
      const { conversationActivity, acknowledgeConversation, markConversationUnread } =
        productRoutes;
      app.on(conversationActivity.method, conversationActivity.path, (c) => {
        const accept = c.req.header('accept') ?? '';
        if (accept.includes('application/json') && !accept.includes('text/event-stream')) {
          c.header('Cache-Control', 'no-store');
          return c.body(current, 200, { 'Content-Type': 'application/json; charset=utf-8' });
        }
        const response = streamSSE(c, (stream) => follow(stream, c.req.raw.signal));
        response.headers.set('Cache-Control', 'no-store, no-transform');
        return response;
      });
      app.on(
        acknowledgeConversation.method,
        acknowledgeConversation.path,
        bodyLimit({ maxSize: 512 }),
        async (c) => {
          const input = acknowledgeConversationSchema.safeParse(
            await c.req.json().catch(() => null),
          );
          if (!input.success) {
            return c.json({ error: 'Invalid completion.' }, 400);
          }
          catalog.acknowledgeCompletion(c.req.param('id'), input.data.submissionId);
          publish();
          return c.body(null, 204);
        },
      );
      app.on(markConversationUnread.method, markConversationUnread.path, (c) => {
        const id = c.req.param('id');
        const session = catalog.findSession(id);
        if (!session) {
          return c.json({ error: 'Unknown session' }, 404);
        }
        if (session.archivedAt) {
          return c.json(
            { error: 'Restore this archived conversation before marking it unread.' },
            409,
          );
        }
        if (running.has(id)) {
          return c.json(
            { error: 'Wait for the active response before marking this conversation unread.' },
            409,
          );
        }
        catalog.markUnread(id, new Date().toISOString());
        publish();
        return c.body(null, 204);
      });
    },
  };
}
