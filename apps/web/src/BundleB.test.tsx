import type { ConversationActivity, WorkspaceFileListing } from '@workspace/protocol/host';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createConversationPlugin } from '@workspace/client/conversation';
import { workbenchClient } from '@workspace/client/workbench';
import { type Plugin, createRuntime } from '@workspace/runtime';
import { ThemeProvider } from '@workspace/ui/components/theme-provider';
import { TooltipProvider } from '@workspace/ui/components/tooltip';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { App } from './App.tsx';
import { createProduct } from './product.ts';

const scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
  Element.prototype,
  'scrollIntoView',
);

beforeAll(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
});

afterAll(() => {
  if (scrollIntoViewDescriptor) {
    Object.defineProperty(Element.prototype, 'scrollIntoView', scrollIntoViewDescriptor);
  } else {
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  }
});

interface MockSession {
  id: string;
  workspaceId: string | null;
  agentPresetId?: string;
  title: string | null;
  isDraft?: boolean;
  savingDraft?: boolean;
  submittingDraft?: boolean;
  accessMode?: 'read-only' | 'workspace-write' | 'full-access';
  boundAccessMode?: 'read-only' | 'workspace-write' | 'full-access';
  activeSubmissionId?: string;
  draft: string;
  messages: readonly [];
}

function createHarness({
  mode = 'demo',
  sessions: initialSessions,
  defaultAccessMode,
  activitySnapshot = {},
  stopImpl,
  sendImpl,
  listWorkspaceFilesImpl,
}: {
  mode?: 'demo' | 'connected';
  sessions: MockSession[];
  defaultAccessMode?: 'read-only' | 'workspace-write' | 'full-access';
  activitySnapshot?: ConversationActivity;
  stopImpl?: (sessionId: string, submissionId: string) => Promise<void>;
  sendImpl?: (sessionId: string, draft: string) => Promise<void>;
  listWorkspaceFilesImpl?: (
    workspaceId: string,
    query: string,
    signal: AbortSignal,
  ) => Promise<WorkspaceFileListing>;
}) {
  let sessions = initialSessions;
  let snapshot = { sessions, defaultAccessMode };
  let activity = activitySnapshot;
  const workspacesSnapshot = [{ id: 'ws-1', name: 'Repo', path: '/repo' }];
  const listeners = new Set<() => void>();
  const activityListeners = new Set<() => void>();

  const notify = () => {
    snapshot = { sessions, defaultAccessMode };
    listeners.forEach((listener) => listener());
  };

  const sentDrafts: string[] = [];
  const stopCalls: Array<{ sessionId: string; submissionId: string }> = [];

  const dataPlugin: Plugin = {
    id: 'test-data',
    provides: ['conversation', 'workspaces'],
    setup(context) {
      context.provide('workspaces', {
        getSnapshot: () => workspacesSnapshot,
        subscribe: () => () => undefined,
        addWorkspace: () => 'ws-1',
      });

      context.provide('conversation', {
        mode,
        initialSessionId: sessions[0]?.id,
        activity: {
          hasSnapshot: () => true,
          getSnapshot: () => activity,
          subscribe: (listener) => {
            activityListeners.add(listener);
            return () => activityListeners.delete(listener);
          },
          observe: () => () => undefined,
          acknowledge: () => Promise.resolve(),
        },
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        createSession: () => 'new-session',
        setDraft: (id, draft) => {
          sessions = sessions.map((session) =>
            session.id === id ? { ...session, draft } : session,
          );
          notify();
        },
        listWorkspaceFiles: listWorkspaceFilesImpl,
        stop: async (sessionId, submissionId) => {
          stopCalls.push({ sessionId, submissionId });
          if (stopImpl) {
            await stopImpl(sessionId, submissionId);
          }
        },
        send: async (sessionId, options) => {
          const current = sessions.find((session) => session.id === sessionId);
          const draft = current?.draft ?? '';
          sentDrafts.push(draft);
          if (sendImpl) {
            await sendImpl(sessionId, draft);
          }
          sessions = sessions.map((session) =>
            session.id === sessionId ? { ...session, draft: '' } : session,
          );
          notify();
          options.onAccepted?.();
        },
      });
    },
  };

  return {
    sentDrafts,
    stopCalls,
    setActiveSubmission(sessionId: string, submissionId: string | undefined) {
      sessions = sessions.map((session) =>
        session.id === sessionId ? { ...session, activeSubmissionId: submissionId } : session,
      );
      notify();
    },
    setActivity(next: ConversationActivity) {
      activity = next;
      activityListeners.forEach((listener) => listener());
    },
    async mount(initialEntry: string) {
      const runtime = await createRuntime([
        workbenchClient,
        dataPlugin,
        createConversationPlugin(false),
      ]);
      render(
        <ThemeProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[initialEntry]}>
              <App views={runtime.get('views')} />
            </MemoryRouter>
          </TooltipProvider>
        </ThemeProvider>,
      );
      return runtime;
    },
  };
}

test('locks composer draft edits during deferred Stop and send cancellation', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  let resolveStop: (() => void) | undefined;

  const harness = createHarness({
    sessions: [
      {
        id: 's-1',
        workspaceId: 'ws-1',
        title: 'Active chat',
        activeSubmissionId: 'sub-1',
        draft: '',
        messages: [],
      },
    ],
    stopImpl: () =>
      new Promise<void>((resolve) => {
        resolveStop = resolve;
      }),
  });

  const runtime = await harness.mount('/chat/s-1');
  onTestFinished(() => runtime.dispose());

  // Switch busy-send setting to "Stop and send" via Settings -> General.
  fireEvent.keyDown(window, { key: ',', ctrlKey: true });
  const busySelect = await screen.findByRole('combobox', { name: 'Send behavior while busy' });
  await user.click(busySelect);
  await user.click(await screen.findByRole('option', { name: 'Stop and send' }));
  await user.click(screen.getByRole('button', { name: 'Close' }));

  const textbox = await screen.findByRole('textbox', { name: 'Message' });
  textbox.focus();
  await user.keyboard('submit this');
  expect(textbox).toHaveValue('submit this');
  await user.click(screen.getByRole('button', { name: 'Stop and send' }));

  await waitFor(() => expect(harness.stopCalls).toHaveLength(1));
  expect(textbox).toHaveAttribute('readonly');

  // Attempting to mutate the draft while cancellation is still pending must not overwrite submission.
  fireEvent.change(textbox, { target: { value: 'private next draft' } });
  expect(textbox).toHaveValue('submit this');

  resolveStop?.();
  await waitFor(() => expect(harness.sentDrafts).toEqual(['submit this']));

  // Restore default busy-send preference so subsequent tests start cleanly.
  fireEvent.keyDown(window, { key: ',', ctrlKey: true });
  await user.click(await screen.findByRole('combobox', { name: 'Send behavior while busy' }));
  await user.click(await screen.findByRole('option', { name: /Queue/i }));
  await user.click(screen.getByRole('button', { name: 'Close' }));
});

test('ignores auto-repeated Escape and requires fresh confirmation when active submission changes', async ({
  onTestFinished,
}) => {
  const harness = createHarness({
    sessions: [
      {
        id: 's-1',
        workspaceId: 'ws-1',
        title: 'Active chat',
        activeSubmissionId: 'sub-1',
        draft: '',
        messages: [],
      },
    ],
  });

  const runtime = await harness.mount('/chat/s-1');
  onTestFinished(() => runtime.dispose());
  await screen.findByRole('textbox', { name: 'Message' });

  // Holding Escape fires repeat=true; must not trigger stop.
  fireEvent.keyDown(window, { key: 'Escape', repeat: false });
  fireEvent.keyDown(window, { key: 'Escape', repeat: true });
  expect(harness.stopCalls).toHaveLength(0);

  // Switching active submission from sub-1 to sub-2 invalidates the pending confirmation for sub-1.
  act(() => {
    harness.setActiveSubmission('s-1', 'sub-2');
  });
  fireEvent.keyDown(window, { key: 'Escape', repeat: false });
  expect(harness.stopCalls).toHaveLength(0);

  // A second distinct Escape for the same sub-2 now stops sub-2.
  fireEvent.keyDown(window, { key: 'Escape', repeat: false });
  await waitFor(() =>
    expect(harness.stopCalls).toEqual([{ sessionId: 's-1', submissionId: 'sub-2' }]),
  );
});

test('keeps mention suggestions closed after selecting before existing whitespace and discloses truncated listings', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const listWorkspaceFiles = vi.fn<
    (workspaceId: string, query: string, signal: AbortSignal) => Promise<WorkspaceFileListing>
  >((_ws, query) => {
    if (query === 'missing') {
      return Promise.resolve({ items: [], truncated: true });
    }
    return Promise.resolve({
      items: [{ path: 'main.ts', kind: 'file' }],
      truncated: false,
    });
  });

  const harness = createHarness({
    sessions: [
      {
        id: 's-1',
        workspaceId: 'ws-1',
        title: 'Mention chat',
        draft: '@ma now',
        messages: [],
      },
    ],
    listWorkspaceFilesImpl: listWorkspaceFiles,
  });

  const runtime = await harness.mount('/chat/s-1');
  onTestFinished(() => runtime.dispose());

  const textbox = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  textbox.focus();
  textbox.setSelectionRange(3, 3);
  fireEvent.click(textbox);

  await waitFor(() =>
    expect(listWorkspaceFiles).toHaveBeenCalledWith('ws-1', 'ma', expect.any(AbortSignal)),
  );
  const option = await screen.findByRole('option', { name: /main\.ts/ });
  await user.click(option);

  expect(textbox).toHaveValue('@main.ts now');
  await new Promise<void>((resolve) => {
    window.setTimeout(resolve, 250);
  });
  expect(screen.queryByRole('listbox', { name: 'Workspace files' })).not.toBeInTheDocument();

  // Truncated empty listing must disclose that some workspace files could not be listed.
  textbox.focus();
  fireEvent.change(textbox, { target: { value: '@missing', selectionStart: 8 } });
  const notices = await screen.findAllByText(/Some workspace files could not be listed/i);
  expect(notices.length).toBeGreaterThanOrEqual(1);
});

test('uses authoritative Host activity for background sessions in Command Palette', async ({
  onTestFinished,
}) => {
  const harness = createHarness({
    sessions: [
      {
        id: 'current',
        workspaceId: 'ws-1',
        title: 'Current chat',
        draft: '',
        messages: [],
      },
      {
        id: 'bg-done',
        workspaceId: 'ws-1',
        title: 'Finished background chat',
        activeSubmissionId: 'stale-sub',
        draft: '',
        messages: [],
      },
    ],
    activitySnapshot: {
      'bg-done': {
        running: false,
        lastActivityAt: '2026-12-19T00:00:00.000Z',
      },
    },
  });

  const runtime = await harness.mount('/chat/current');
  onTestFinished(() => runtime.dispose());
  await screen.findByRole('textbox', { name: 'Message' });

  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const dialog = await screen.findByRole('dialog');
  const item = await within(dialog).findByText('Finished background chat');
  const optionRow = item.closest('[cmdk-item]');
  expect(optionRow).not.toBeNull();
  expect(optionRow).not.toHaveTextContent('Working');
});

test('prevents Tab mention selection from mutating draft during deferred Stop and send cancellation', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  let resolveStop: (() => void) | undefined;

  const harness = createHarness({
    sessions: [
      {
        id: 's-1',
        workspaceId: 'ws-1',
        title: 'Active chat',
        activeSubmissionId: 'sub-1',
        draft: 'submit @ma now',
        messages: [],
      },
    ],
    listWorkspaceFilesImpl: () =>
      Promise.resolve({ items: [{ path: 'main.ts', kind: 'file' }], truncated: false }),
    stopImpl: () =>
      new Promise<void>((resolve) => {
        resolveStop = resolve;
      }),
  });

  const runtime = await harness.mount('/chat/s-1');
  onTestFinished(() => runtime.dispose());

  fireEvent.keyDown(window, { key: ',', ctrlKey: true });
  await user.click(await screen.findByRole('combobox', { name: 'Send behavior while busy' }));
  await user.click(await screen.findByRole('option', { name: 'Stop and send' }));
  await user.click(screen.getByRole('button', { name: 'Close' }));

  const textbox = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  textbox.focus();
  textbox.setSelectionRange(10, 10);
  fireEvent.click(textbox);
  await screen.findByRole('option', { name: /main\.ts/ });

  await user.click(screen.getByRole('button', { name: 'Stop and send' }));
  await waitFor(() => expect(harness.stopCalls).toHaveLength(1));

  // Refocusing the read-only editor at @ma and waiting past the debounce must keep mentions closed and ignore Tab.
  textbox.focus();
  textbox.setSelectionRange(10, 10);
  fireEvent.click(textbox);
  await new Promise<void>((resolve) => {
    window.setTimeout(resolve, 200);
  });
  expect(screen.queryByRole('listbox', { name: 'Workspace files' })).not.toBeInTheDocument();
  fireEvent.keyDown(textbox, { key: 'Tab' });
  expect(textbox).toHaveValue('submit @ma now');

  resolveStop?.();
  await waitFor(() => expect(harness.sentDrafts).toEqual(['submit @ma now']));

  fireEvent.keyDown(window, { key: ',', ctrlKey: true });
  await user.click(await screen.findByRole('combobox', { name: 'Send behavior while busy' }));
  await user.click(await screen.findByRole('option', { name: /Queue/i }));
  await user.click(screen.getByRole('button', { name: 'Close' }));
});

test('keeps dismissed mentions closed on ArrowLeft and resumes autocomplete on Backspace before newline', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const listWorkspaceFiles = vi.fn<
    (workspaceId: string, query: string, signal: AbortSignal) => Promise<WorkspaceFileListing>
  >(() => Promise.resolve({ items: [{ path: 'main.ts', kind: 'file' }], truncated: false }));

  const harness = createHarness({
    sessions: [
      {
        id: 's-1',
        workspaceId: 'ws-1',
        title: 'Newline mention chat',
        draft: '@ma\nnow',
        messages: [],
      },
    ],
    listWorkspaceFilesImpl: listWorkspaceFiles,
  });

  const runtime = await harness.mount('/chat/s-1');
  onTestFinished(() => runtime.dispose());

  const textbox = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  textbox.focus();
  textbox.setSelectionRange(3, 3);
  fireEvent.click(textbox);

  const option = await screen.findByRole('option', { name: /main\.ts/ });
  await user.click(option);
  expect(textbox).toHaveValue('@main.ts\nnow');
  expect(screen.queryByRole('listbox', { name: 'Workspace files' })).not.toBeInTheDocument();

  // Caret-only ArrowLeft inside the completed token must keep suggestions closed.
  textbox.focus();
  textbox.setSelectionRange(7, 7);
  fireEvent.keyUp(textbox, { key: 'ArrowLeft' });
  await new Promise<void>((resolve) => {
    window.setTimeout(resolve, 200);
  });
  expect(screen.queryByRole('listbox', { name: 'Workspace files' })).not.toBeInTheDocument();

  // Backspace deletes the trailing 's', which must clear dismissal and re-query 'main.t'.
  fireEvent.change(textbox, { target: { value: '@main.t\nnow', selectionStart: 7 } });
  await waitFor(() =>
    expect(listWorkspaceFiles).toHaveBeenCalledWith('ws-1', 'main.t', expect.any(AbortSignal)),
  );
  expect(await screen.findByRole('option', { name: /main\.ts/ })).toBeInTheDocument();

  // Escape dismissal followed by ArrowLeft inside the token must stay closed and allow Enter to send unchanged.
  fireEvent.keyDown(textbox, { key: 'Escape' });
  expect(screen.queryByRole('listbox', { name: 'Workspace files' })).not.toBeInTheDocument();
  textbox.setSelectionRange(6, 6);
  fireEvent.keyUp(textbox, { key: 'ArrowLeft' });
  await new Promise<void>((resolve) => {
    window.setTimeout(resolve, 200);
  });
  expect(screen.queryByRole('listbox', { name: 'Workspace files' })).not.toBeInTheDocument();
  fireEvent.keyDown(textbox, { key: 'Enter' });
  await waitFor(() => expect(harness.sentDrafts).toEqual(['@main.t\nnow']));
});

test('does not transmit a replacement draft if chats are switched and edited during deferred Stop and send', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  let resolveStop: (() => void) | undefined;

  const harness = createHarness({
    sessions: [
      {
        id: 's-1',
        workspaceId: 'ws-1',
        title: 'Busy chat',
        activeSubmissionId: 'sub-1',
        draft: 'original prompt',
        messages: [],
      },
      {
        id: 's-2',
        workspaceId: 'ws-1',
        title: 'Other chat',
        draft: '',
        messages: [],
      },
    ],
    stopImpl: () =>
      new Promise<void>((resolve) => {
        resolveStop = resolve;
      }),
  });

  const runtime = await harness.mount('/chat/s-1');
  onTestFinished(() => runtime.dispose());

  fireEvent.keyDown(window, { key: ',', ctrlKey: true });
  await user.click(await screen.findByRole('combobox', { name: 'Send behavior while busy' }));
  await user.click(await screen.findByRole('option', { name: 'Stop and send' }));
  await user.click(screen.getByRole('button', { name: 'Close' }));

  await user.click(screen.getByRole('button', { name: 'Stop and send' }));
  await waitFor(() => expect(harness.stopCalls).toHaveLength(1));

  // Switch away to Other chat, return to Busy chat while stop is still pending, and replace the draft.
  await user.click(screen.getAllByRole('link', { name: /Other chat/i })[0]);
  await user.click(screen.getAllByRole('link', { name: /Busy chat/i })[0]);
  const textbox = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(textbox, { target: { value: 'private replacement draft' } });

  resolveStop?.();
  await new Promise<void>((resolve) => {
    window.setTimeout(resolve, 100);
  });
  expect(harness.sentDrafts).toEqual([]);

  fireEvent.keyDown(window, { key: ',', ctrlKey: true });
  await user.click(await screen.findByRole('combobox', { name: 'Send behavior while busy' }));
  await user.click(await screen.findByRole('option', { name: /Queue/i }));
  await user.click(screen.getByRole('button', { name: 'Close' }));
});

test('keeps displaying bound Full access even when preset capabilities no longer include shell', async ({
  onTestFinished,
}) => {
  const harness = createHarness({
    mode: 'connected',
    defaultAccessMode: 'read-only',
    sessions: [
      {
        id: 'draft-1',
        workspaceId: 'ws-1',
        agentPresetId: 'standard',
        title: null,
        isDraft: true,
        savingDraft: true,
        boundAccessMode: 'full-access',
        draft: 'Retry me',
        messages: [],
      },
    ],
  });

  const runtime = await harness.mount('/chat/draft-1');
  onTestFinished(() => runtime.dispose());

  const accessButton = await screen.findByRole('combobox', { name: 'Access mode' });
  expect(accessButton).toHaveTextContent('Full access');
  expect(accessButton).toBeDisabled();
});

test('disables Send with progress across remounts during a delayed first receipt and keeps post-502 retry enabled', async ({
  onTestFinished,
}) => {
  let resolveReceipt: ((response: Response) => void) | undefined;
  let createAttempts = 0;
  let postCount = 0;
  let createdId = '';

  const fetchHost: typeof fetch = (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
      'http://localhost',
    );
    const method = init?.method ?? 'GET';
    if (url.pathname === '/api/conversations' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/repo' }],
          sessions: [
            {
              id: 'other-chat',
              title: 'Other chat',
              workspaceId: 'ws-1',
              agentPresetId: 'standard',
              agentPresetName: 'Standard',
              agentPresetVersion: 1,
              agentPresetCapabilities: ['file.read'],
              runSettings: { model: 'provider/m', effort: 'default' },
              accessMode: 'read-only',
            },
          ],
          models: [
            { id: 'provider/m', name: 'Model', providerName: 'Provider', efforts: ['low', 'high'] },
          ],
          defaultModel: 'provider/m',
          defaultAccessMode: 'read-only',
        }),
      );
    }
    if (url.pathname === '/api/agent-presets' && method === 'GET') {
      return Promise.resolve(
        Response.json({
          presets: [
            {
              id: 'standard',
              version: 1,
              name: 'Standard',
              description: '',
              instructions: 'Help.',
              capabilities: ['file.read'],
            },
          ],
          capabilities: [{ id: 'file.read', name: 'Read', description: '', access: 'files' }],
          defaultPresetId: 'standard',
        }),
      );
    }
    if (url.pathname === '/api/conversations/activity' && method === 'GET') {
      return Promise.resolve(Response.json({}));
    }
    if (url.pathname === '/api/conversations' && method === 'POST') {
      createAttempts += 1;
      const parsed: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'id' in parsed &&
        typeof parsed.id === 'string'
      ) {
        createdId = parsed.id;
      }
      if (createAttempts === 1) {
        return Promise.reject(new TypeError('Uncertain network drop'));
      }
      return Promise.resolve(
        Response.json({
          id: createdId,
          title: null,
          workspaceId: 'ws-1',
          agentPresetId: 'standard',
          agentPresetName: 'Standard',
          agentPresetVersion: 1,
          agentPresetCapabilities: ['file.read'],
          runSettings: { model: 'provider/m', effort: 'default' },
          accessMode: 'read-only',
        }),
      );
    }
    if (url.pathname.startsWith('/api/conversations/') && method === 'POST') {
      postCount += 1;
      return new Promise<Response>((resolve) => {
        resolveReceipt = resolve;
      });
    }
    if (url.searchParams.get('view') === 'updates') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  const user = userEvent.setup();
  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());
  const draftId = product.get('conversation').initialSessionId;

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={[`/chat/${draftId}`]}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  // 1. Uncertain creation failure leaves configuration locked but keeps Send enabled for retry.
  const initialBox = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  fireEvent.change(initialBox, { target: { value: 'First message' } });
  await user.click(screen.getByRole('button', { name: 'Send message' }));
  await waitFor(() => expect(createAttempts).toBe(1));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled());

  // 2. Retry succeeds creation and waits on a delayed receipt; switch away and return (remount).
  await user.click(screen.getByRole('button', { name: 'Send message' }));
  await waitFor(() => expect(postCount).toBe(1));

  await user.click(screen.getAllByRole('link', { name: /Other chat/i })[0]);
  await user.click(screen.getAllByRole('link', { name: /New session/i })[0]);

  const remountedBox = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
  expect(remountedBox).toHaveAttribute('readonly');
  const sendingButton = screen.getByRole('button', { name: 'Sending message' });
  expect(sendingButton).toHaveAttribute('aria-disabled', 'true');

  // 3. Once the receipt arrives, the composer unlocks and clears the accepted draft.
  resolveReceipt?.(
    Response.json(
      {
        submissionId: 'sub-1',
        streamUrl: `http://localhost/api/conversations/${draftId}`,
        offset: '-1',
      },
      { status: 202 },
    ),
  );
  await waitFor(() => expect(remountedBox).not.toHaveAttribute('readonly'));
  expect(remountedBox).toHaveValue('');
});

test('explicit notification navigation dismisses open Settings and Command Palette even on the same route', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  const product = await createProduct(false);
  onTestFinished(() => product.dispose());
  const sessions = product.get('conversation').getSnapshot().sessions;
  const firstId = sessions[0]?.id ?? 's-1';
  const secondId = sessions[1]?.id ?? firstId;

  function Navigator({ target }: { target?: { path: string; seq: number } }) {
    const navigate = useNavigate();
    if (!target) {
      return null;
    }
    return (
      <button
        type="button"
        onClick={() => {
          void navigate(target.path, { state: { dismissOverlays: target.seq } });
        }}
      >
        Notify open
      </button>
    );
  }

  const renderTree = (target?: { path: string; seq: number }) => (
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={[`/chat/${firstId}`]}>
          <Navigator target={target} />
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>
  );

  const { rerender } = render(renderTree({ path: `/chat/${secondId}`, seq: 1 }));

  // 1. Open Settings, then navigate via notification click to another chat on the same host.
  await user.click(await screen.findByRole('button', { name: 'Settings' }));
  expect(await screen.findByRole('dialog', { name: 'Settings' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Notify open', hidden: true }));
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument(),
  );
  expect(screen.getByRole('main')).toBeVisible();

  // 2. Open Settings again on the target route and click a notification for the exact same route.
  rerender(renderTree({ path: `/chat/${secondId}`, seq: 2 }));
  await user.click(screen.getByRole('button', { name: 'Settings' }));
  expect(await screen.findByRole('dialog', { name: 'Settings' })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Notify open', hidden: true }));
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument(),
  );
  expect(screen.getByRole('main')).toBeVisible();

  // 3. Open Command Palette and verify notification navigation also dismisses it.
  rerender(renderTree({ path: `/chat/${firstId}`, seq: 3 }));
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  expect(await screen.findByPlaceholderText(/search sessions/i)).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Notify open', hidden: true }));
  await waitFor(() =>
    expect(screen.queryByPlaceholderText(/search sessions/i)).not.toBeInTheDocument(),
  );
});

test('notification-driven Settings dismissal preserves unsaved Agent preset instructions', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();

  const fetchHost: typeof fetch = (input) => {
    const path = new URL(input instanceof Request ? input.url : String(input), 'http://localhost')
      .pathname;
    if (path === '/api/conversations') {
      return Promise.resolve(
        Response.json({
          workspaces: [{ id: 'ws-1', name: 'Repo', path: '/repo' }],
          sessions: [
            {
              id: 's-1',
              workspaceId: 'ws-1',
              title: 'Alpha chat',
              agentPresetId: 'default',
              agentPresetName: 'Standard',
              agentPresetVersion: 1,
              agentPresetCapabilities: [],
              runSettings: { model: 'test-model', effort: 'default' },
              accessMode: 'read-only',
              createdOrder: 1,
              updatedAt: '2026-12-20T00:00:00.000Z',
              pinnedAt: null,
              archivedAt: null,
            },
          ],
          models: [],
          defaultModel: null,
        }),
      );
    }
    if (path === '/api/agent-presets') {
      return Promise.resolve(
        Response.json({
          defaultPresetId: 'default',
          capabilities: [],
          presets: [
            {
              id: 'default',
              name: 'Standard',
              description: 'Default preset',
              instructions: 'Original instructions.',
              capabilities: [],
              version: 1,
            },
          ],
        }),
      );
    }
    if (path === '/api/providers') {
      return Promise.resolve(Response.json({ providers: [] }));
    }
    if (path === '/api/conversations/activity') {
      return Promise.resolve(Response.json({}));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());

  function NotifyButton({ seq }: { seq: number }) {
    const navigate = useNavigate();
    return (
      <button
        type="button"
        onClick={() => {
          void navigate('/chat/s-1', { replace: true, state: { dismissOverlays: seq } });
        }}
      >
        Notify same chat
      </button>
    );
  }

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/s-1']}>
          <NotifyButton seq={1} />
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  // Open Settings -> Agent presets -> New preset and type unsaved instructions.
  await user.click(await screen.findByRole('button', { name: 'Settings' }));
  await user.click(await screen.findByRole('button', { name: 'Agent presets' }));
  await user.click(await screen.findByRole('button', { name: 'New preset' }));
  const instructions = await screen.findByLabelText('Instructions');
  await user.type(instructions, 'Always explain trade-offs first.');
  expect(instructions).toHaveValue('Always explain trade-offs first.');

  // Same-route notification click dismisses Settings and reveals main.
  fireEvent.click(screen.getByRole('button', { name: 'Notify same chat', hidden: true }));
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument(),
  );
  expect(screen.getByRole('main')).toBeVisible();

  // Reopening Settings -> Agent presets restores the unsaved preset editor draft intact.
  await user.click(screen.getByRole('button', { name: 'Settings' }));
  await user.click(await screen.findByRole('button', { name: 'Agent presets' }));
  expect(await screen.findByLabelText('Instructions')).toHaveValue(
    'Always explain trade-offs first.',
  );
});

test('Agent presets store keeps saving locked across remounts and recovers from 409 conflicts on reopen', async ({
  onTestFinished,
}) => {
  const user = userEvent.setup();
  let presetVersion = 1;
  let releaseDelayedSave: ((response: Response) => void) | undefined;
  let holdNextPut = true;
  const submittedPuts: Array<{ id: string; version: number; instructions: string }> = [];

  const fetchHost: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input), 'http://localhost')
      .pathname;
    if (path === '/api/conversations') {
      return Response.json({
        workspaces: [{ id: 'ws-1', name: 'Repo', path: '/repo' }],
        sessions: [
          {
            id: 's-1',
            workspaceId: 'ws-1',
            title: 'Alpha chat',
            agentPresetId: 'alpha',
            agentPresetName: 'Alpha',
            agentPresetVersion: presetVersion,
            agentPresetCapabilities: [],
            runSettings: { model: 'test-model', effort: 'default' },
            accessMode: 'read-only',
            createdOrder: 1,
            updatedAt: '2026-12-20T00:00:00.000Z',
            pinnedAt: null,
            archivedAt: null,
          },
        ],
        models: [],
        defaultModel: null,
      });
    }
    if (path === '/api/agent-presets') {
      return Response.json({
        defaultPresetId: 'alpha',
        capabilities: [],
        presets: [
          {
            id: 'alpha',
            name: 'Alpha',
            description: 'First preset',
            instructions: `Alpha v${presetVersion}`,
            capabilities: [],
            version: presetVersion,
          },
          {
            id: 'beta',
            name: 'Beta',
            description: 'Second preset',
            instructions: 'Beta v1',
            capabilities: [],
            version: 1,
          },
        ],
      });
    }
    if (path.startsWith('/api/agent-presets/') && init?.method === 'PUT') {
      const id = path.slice('/api/agent-presets/'.length);
      const parsed: unknown = JSON.parse(typeof init.body === 'string' ? init.body : '{}');
      const record =
        typeof parsed === 'object' && parsed !== null
          ? Object.fromEntries(Object.entries(parsed))
          : {};
      const name = typeof record.name === 'string' ? record.name : '';
      const description = typeof record.description === 'string' ? record.description : '';
      const instructionsText = typeof record.instructions === 'string' ? record.instructions : '';
      const capabilities = Array.isArray(record.capabilities)
        ? record.capabilities.filter((item): item is string => typeof item === 'string')
        : [];
      const version = typeof record.version === 'number' ? record.version : 0;
      submittedPuts.push({ id, version, instructions: instructionsText });
      if (holdNextPut) {
        holdNextPut = false;
        return new Promise<Response>((resolve) => {
          releaseDelayedSave = resolve;
        });
      }
      if (id === 'alpha' && version !== presetVersion) {
        return Response.json(
          { error: 'This preset has changed. Reopen it before saving.' },
          { status: 409 },
        );
      }
      presetVersion += 1;
      return Response.json({
        id,
        name,
        description,
        instructions: instructionsText,
        capabilities,
        version: presetVersion,
      });
    }
    if (path === '/api/providers') {
      return Response.json({ providers: [] });
    }
    if (path === '/api/conversations/activity') {
      return Response.json({});
    }
    return new Response(null, { status: 404 });
  };

  const product = await createProduct(true, { fetchHost });
  onTestFinished(() => product.dispose());

  render(
    <ThemeProvider>
      <TooltipProvider>
        <MemoryRouter initialEntries={['/chat/s-1']}>
          <App views={product.get('views')} />
        </MemoryRouter>
      </TooltipProvider>
    </ThemeProvider>,
  );

  // 1. Start saving Alpha, close & reopen Settings mid-flight: saving lock must persist across remount.
  await user.click(await screen.findByRole('button', { name: 'Settings' }));
  await user.click(await screen.findByRole('button', { name: 'Agent presets' }));
  await user.click(await screen.findByRole('button', { name: 'Edit Alpha' }));
  const instructions = await screen.findByLabelText('Instructions');
  await user.clear(instructions);
  await user.type(instructions, 'Updated alpha');
  await user.click(screen.getByRole('button', { name: 'Save preset' }));
  expect(screen.getByRole('button', { name: /Save preset/i })).toHaveAttribute(
    'aria-disabled',
    'true',
  );

  await user.click(screen.getByRole('button', { name: 'Close' }));
  await user.click(screen.getByRole('button', { name: 'Settings' }));
  await user.click(await screen.findByRole('button', { name: 'Agent presets' }));
  expect(await screen.findByRole('button', { name: /Save preset/i })).toHaveAttribute(
    'aria-disabled',
    'true',
  );

  // Finish the delayed save (advances Alpha to version 2).
  presetVersion = 2;
  releaseDelayedSave?.(
    Response.json({
      id: 'alpha',
      name: 'Alpha',
      description: 'First preset',
      instructions: 'Updated alpha',
      capabilities: [],
      version: 2,
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Save preset' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    ),
  );

  // 2. Another client advances Alpha to version 3: saving version 2 receives 409 Conflict.
  presetVersion = 3;
  const field = await screen.findByLabelText('Instructions');
  await user.type(field, ' conflicting edit');
  await user.click(screen.getByRole('button', { name: 'Save preset' }));
  expect(
    await screen.findByText('This preset has changed. Reopen it before saving.'),
  ).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Reload latest' })).toBeInTheDocument();

  // Closing Settings and reopening follows the Host's prescribed workflow and submits version 3.
  await user.click(screen.getByRole('button', { name: 'Close' }));
  await user.click(screen.getByRole('button', { name: 'Settings' }));
  await user.click(await screen.findByRole('button', { name: 'Agent presets' }));
  await user.click(await screen.findByRole('button', { name: 'Edit Alpha' }));
  expect(await screen.findByLabelText('Instructions')).toHaveValue('Alpha v3');
  await user.click(screen.getByRole('button', { name: 'Save preset' }));
  await waitFor(() => expect(submittedPuts.at(-1)).toMatchObject({ id: 'alpha', version: 3 }));

  // 3. Unsaved non-conflicted edit survives a remote version bump when returning via All presets.
  const latestField = await screen.findByLabelText('Instructions');
  await user.type(latestField, ' local draft');
  await user.click(screen.getByRole('button', { name: /All presets/i }));
  await user.click(screen.getByRole('button', { name: 'Close' }));
  presetVersion = 5;
  await user.click(screen.getByRole('button', { name: 'Settings' }));
  await user.click(await screen.findByRole('button', { name: 'Agent presets' }));
  await user.click(await screen.findByRole('button', { name: 'Edit Alpha' }));
  expect(await screen.findByLabelText('Instructions')).toHaveValue('Alpha v3 local draft');
  expect(await screen.findByRole('button', { name: 'Reload latest' })).toBeInTheDocument();
});
