import {
  type ConversationActivity,
  DESKTOP_NOTIFICATION_MODE_PATH,
  DESKTOP_NOTIFY_PATH,
  type DesktopNotificationMode,
  type DesktopNotificationRequest,
  MANUAL_UNREAD_MARKER,
  desktopNotificationModeSchema,
} from '@workspace/protocol/host';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@workspace/ui/components/field';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@workspace/ui/components/select';
import { useId } from 'react';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

const cooldownMs = 2_000;
const maxNotifiedKeys = 200;

const modeLabels: Record<DesktopNotificationMode, string> = {
  unfocused: 'Only when unfocused',
  always: 'Always',
  off: 'Off',
};

export function createNotificationSettings() {
  const store = createStore<{
    mode: DesktopNotificationMode | null;
    busy: boolean;
    error?: string;
  }>(() => ({ mode: null, busy: true }));

  async function sync(mode?: DesktopNotificationMode) {
    store.setState({ busy: true, error: undefined });
    try {
      const response = await fetch(DESKTOP_NOTIFICATION_MODE_PATH, {
        ...(mode
          ? {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(mode),
            }
          : {}),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        throw new Error();
      }
      const value: unknown = await response.json();
      if (!mode && value === null) {
        store.setState({
          busy: false,
          error: 'Notification settings are damaged. Select a mode to restore notifications.',
        });
        return;
      }
      store.setState({ mode: desktopNotificationModeSchema.parse(value), busy: false });
    } catch {
      store.setState({
        busy: false,
        error: mode
          ? 'Could not save notification settings.'
          : 'Could not read notification settings.',
      });
    }
  }

  const ready = sync();
  return {
    store,
    getMode: () => store.getState().mode,
    ready,
    save(mode: DesktopNotificationMode) {
      if (!store.getState().busy) {
        void sync(mode);
      }
    },
  };
}

export function DesktopNotificationsSettingsField({
  settings,
}: {
  settings: ReturnType<typeof createNotificationSettings>;
}) {
  const id = useId();
  const errorId = useId();
  const { mode, busy, error } = useStore(settings.store);

  return (
    <FieldSet>
      <FieldLegend>Notifications</FieldLegend>
      <FieldGroup>
        <Field orientation="responsive">
          <FieldContent>
            <FieldLabel htmlFor={id}>Desktop notifications</FieldLabel>
            <FieldDescription>
              Show a native notification when an agent finishes or fails a response.
            </FieldDescription>
            <FieldError id={errorId}>{error}</FieldError>
          </FieldContent>
          <Select
            disabled={busy}
            value={mode}
            items={modeLabels}
            onValueChange={(value) => {
              if (value === 'unfocused' || value === 'always' || value === 'off') {
                settings.save(value);
              }
            }}
          >
            <SelectTrigger
              id={id}
              aria-describedby={error ? errorId : undefined}
              className="touch-target"
            >
              <SelectValue placeholder={busy ? 'Loading…' : 'Select a mode'} />
            </SelectTrigger>
            <SelectContent align="end" alignItemWithTrigger={false}>
              <SelectGroup>
                {Object.entries(modeLabels).map(([value, label]) => (
                  <SelectItem key={value} value={value} className="touch-target">
                    {label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>
      </FieldGroup>
    </FieldSet>
  );
}

export interface NotifierHostInfo {
  id: string;
  kind: 'local' | 'url' | 'ssh';
  label: string;
}

function formatNotificationTitle(host: NotifierHostInfo, sessionTitle: string): string {
  const cleanTitle = sessionTitle.trim() || 'New session';
  const combined = host.kind === 'local' ? cleanTitle : `${cleanTitle} · ${host.label}`;
  return combined.length > 120 ? `${combined.slice(0, 117)}…` : combined;
}

export function sendDesktopNotification(payload: DesktopNotificationRequest): Promise<void> {
  return fetch(DESKTOP_NOTIFY_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5_000),
  })
    .then(async (response) => {
      await response.body?.cancel();
    })
    .catch(() => undefined);
}

export function isDesktopWindowFocused(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

export function createDesktopNotifier({
  send = sendDesktopNotification,
  isFocused = isDesktopWindowFocused,
  getMode,
  ready,
  now = () => Date.now(),
}: {
  send?: (payload: DesktopNotificationRequest) => Promise<void> | void;
  isFocused?: () => boolean;
  getMode: () => DesktopNotificationMode | null;
  ready?: Promise<void>;
  now?: () => number;
}) {
  const baselines = new Map<string, ConversationActivity>();
  const lastNotifiedAt = new Map<string, number>();
  const notifiedKeys = new Set<string>();

  function rememberNotified(key: string) {
    notifiedKeys.add(key);
    while (notifiedKeys.size > maxNotifiedKeys) {
      const oldest = notifiedKeys.values().next().value;
      if (oldest === undefined) {
        break;
      }
      notifiedKeys.delete(oldest);
    }
  }

  return {
    resetHost(hostId: string) {
      baselines.delete(hostId);
      lastNotifiedAt.delete(hostId);
    },
    async observe(
      host: NotifierHostInfo,
      activity: ConversationActivity,
      resolveTitle: (sessionId: string) => string,
    ) {
      const baseline = baselines.get(host.id);
      baselines.set(host.id, activity);
      if (!baseline) {
        return;
      }
      if (getMode() === null) {
        await ready;
        if (!baselines.has(host.id)) {
          return;
        }
      }
      const mode = getMode();
      if (!mode || mode === 'off' || (mode === 'unfocused' && isFocused())) {
        return;
      }

      const timestamp = now();
      const last = lastNotifiedAt.get(host.id);
      if (last !== undefined && timestamp - last < cooldownMs) {
        return;
      }

      for (const [sessionId, item] of Object.entries(activity)) {
        if (!item || item.running) {
          continue;
        }
        const previous = baseline[sessionId];
        const failure = item.lastFailure !== previous?.lastFailure && item.lastFailure;
        const unread =
          item.unreadCompletion !== previous?.unreadCompletion &&
          item.unreadCompletion !== MANUAL_UNREAD_MARKER &&
          item.unreadCompletion;
        const submissionId = failure || unread;
        if (!submissionId) {
          continue;
        }
        const key = `${host.id}\0${sessionId}\0${submissionId}`;
        if (notifiedKeys.has(key)) {
          continue;
        }
        rememberNotified(key);
        lastNotifiedAt.set(host.id, timestamp);
        void send({
          title: formatNotificationTitle(host, resolveTitle(sessionId)),
          body: failure ? 'Response failed' : 'Response ready',
          hostId: host.id,
          sessionId,
        });
        break;
      }
    },
  };
}
