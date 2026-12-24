import {
  CONVERSATION_ACTIVITY_PATH,
  CONVERSATION_PATH,
  type ConversationActivity,
  conversationActivitySchema,
} from '@workspace/protocol/host';
import { EventSource } from 'eventsource';
import type { HostRequest } from '../../../transport/host-http.js';
import { createStore } from '../../../state/store.js';

export function createConversationActivity(
  signal: AbortSignal,
  fetchHost: typeof fetch,
  request: HostRequest,
) {
  const empty: ConversationActivity = {};
  const { getSnapshot, subscribe, publish } = createStore<{ activity?: ConversationActivity }>({});
  const localMarkCounts = new Map<string, number>();
  let observers = 0;
  let stopStream: (() => void) | undefined;

  function openStream() {
    const url = new URL(CONVERSATION_ACTIVITY_PATH, window.location.origin);
    const stream = new EventSource(url, {
      async fetch(input, init) {
        const response = await fetchHost(input, init);
        // An unavailable proxy or Host is a reconnectable transport failure.
        if (response.status >= 500) {
          await response.body?.cancel();
          throw new Error(`Conversation status stream: HTTP ${response.status}`);
        }
        return response;
      },
    });

    const close = () => {
      if (stopStream !== close) {
        return;
      }
      stopStream = undefined;
      stream.close();
      signal.removeEventListener('abort', close);
      publish({});
    };

    stream.onmessage = ({ data }: MessageEvent<string>) => {
      try {
        publish({ activity: conversationActivitySchema.parse(JSON.parse(data)) });
      } catch {
        close();
      }
    };
    stream.onerror = () => {
      if (stream.readyState === EventSource.CLOSED) {
        close();
        return;
      }
      publish({});
    };
    signal.addEventListener('abort', close, { once: true });
    stopStream = close;
    if (signal.aborted) {
      close();
    }
  }

  return {
    getSnapshot: () => getSnapshot().activity ?? empty,
    hasSnapshot: () => getSnapshot().activity !== undefined,
    subscribe,
    observe() {
      observers++;
      if (!stopStream && !signal.aborted) {
        openStream();
      }
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        observers = Math.max(0, observers - 1);
        if (observers === 0) {
          stopStream?.();
        }
      };
    },
    reconnect() {
      stopStream?.();
      if (observers > 0 && !signal.aborted) {
        openStream();
      }
    },
    async acknowledge(id: string, submissionId: string) {
      await request(`${CONVERSATION_PATH}/${encodeURIComponent(id)}/read`, { submissionId }, 'PUT');
    },
    async markUnread(id: string) {
      localMarkCounts.set(id, (localMarkCounts.get(id) ?? 0) + 1);
      await request(`${CONVERSATION_PATH}/${encodeURIComponent(id)}/unread`, undefined, 'PUT');
    },
    localMarkCount(id: string) {
      return localMarkCounts.get(id) ?? 0;
    },
  };
}
