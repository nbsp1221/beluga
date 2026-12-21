import { Button } from '@workspace/ui/components/button';
import { Dialog } from '@workspace/ui/components/dialog';
import { PaneTabsList } from '@workspace/ui/components/pane-tabs-list';
import { ShellButton } from '@workspace/ui/components/shell-button';
import { TabsTrigger } from '@workspace/ui/components/tabs';
import { toast } from '@workspace/ui/components/toast';
import { ToolbarSelect } from '@workspace/ui/components/toolbar-select';
import { ArchiveRestore, ArrowLeft, PanelLeft, PanelRight, SlidersHorizontal } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { AgentPresetsClient } from '../../agent-presets/contract.js';
import type { WorkspaceClient } from '../../workspaces/contract.js';
import type {
  ConversationClient,
  ConversationView,
  ConversationViews,
  Session,
} from '../contract.js';
import { useLayout } from '../../../workbench/contract.js';
import { sessionTitle } from '../contract.js';
import { WorkspaceDialogContent, WorkspaceStart } from './workspace-form.js';
import { WorkspacePicker } from './workspace-picker.js';

export function DraftSetupHeader({
  mobile,
  clientMode,
  session,
  workspaces,
  workspace,
  workspacePickerOpen,
  onWorkspacePickerOpenChange,
  onAddWorkspace,
  onSelectWorkspace,
  catalog,
  agentPresetId,
  onSelectPreset,
  mode,
  onModeChange,
  presetError,
  sessionError,
}: {
  mobile: boolean;
  clientMode: ConversationClient['mode'];
  session: Session;
  workspaces: ReturnType<WorkspaceClient['getSnapshot']>;
  workspace: ReturnType<WorkspaceClient['getSnapshot']>[number] | undefined;
  workspacePickerOpen: boolean;
  onWorkspacePickerOpenChange: (open: boolean) => void;
  onAddWorkspace: () => void;
  onSelectWorkspace: (id: string) => void;
  catalog: ReturnType<AgentPresetsClient['getSnapshot']> | undefined;
  agentPresetId: string | undefined;
  onSelectPreset: (id: string) => void;
  mode: string;
  onModeChange: (mode: string) => void;
  presetError: string | undefined;
  sessionError: string | undefined;
}) {
  return (
    <>
      {!mobile && (
        <h2 className="mb-6 px-2 text-center text-2xl leading-8 font-medium text-balance">
          Beluga
        </h2>
      )}
      <div className="mb-2 flex min-w-0 flex-wrap items-center gap-2 px-2">
        <WorkspacePicker
          workspaces={workspaces}
          selected={workspace}
          open={workspacePickerOpen}
          onOpenChange={onWorkspacePickerOpenChange}
          disabled={session.savingDraft}
          onAdd={onAddWorkspace}
          onSelect={onSelectWorkspace}
        />
        {session.isDraft && catalog && (
          <ToolbarSelect
            label="Agent preset"
            disabled={session.savingDraft || !catalog.presets.length}
            value={agentPresetId ?? ''}
            options={catalog.presets.map((preset) => preset.id)}
            getLabel={(id) =>
              catalog.presets.find((preset) => preset.id === id)?.name ?? 'Choose agent preset'
            }
            getDescription={(id) => catalog.presets.find((preset) => preset.id === id)?.description}
            onChange={onSelectPreset}
          >
            <SlidersHorizontal />
          </ToolbarSelect>
        )}
        {clientMode === 'demo' && !mobile && (
          <ToolbarSelect
            label="Agent mode"
            className="max-w-full text-muted-foreground"
            value={mode}
            options={['Standard mode', 'Plan mode']}
            onChange={onModeChange}
          >
            <SlidersHorizontal />
          </ToolbarSelect>
        )}
      </div>
      {presetError && <p className="mb-2 px-2 text-sm text-muted-foreground">{presetError}</p>}
      {sessionError && (
        <p role="alert" className="mb-2 px-2 text-sm text-destructive">
          {sessionError}
        </p>
      )}
    </>
  );
}

export function EmptyWorkspaceScreen({
  workspaceClient,
  mobile,
  open,
  onOpenChange,
  onAdded,
}: {
  workspaceClient: WorkspaceClient;
  mobile: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: (workspaceId: string) => Promise<void>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <div className="flex h-full min-h-0 flex-1 items-center justify-center p-6">
        <WorkspaceStart />
      </div>
      <WorkspaceDialogContent
        client={workspaceClient}
        mobile={mobile}
        open={open}
        onAdded={onAdded}
      />
    </Dialog>
  );
}

export function ArchivedConversationBar({
  canRestore,
  onRestore,
}: {
  canRestore: boolean;
  onRestore: () => Promise<void> | undefined;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-2xl border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
      <span>This conversation is archived. Restore it to continue chatting.</span>
      {canRestore && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={() => {
            void onRestore()?.catch(() => {
              toast.add({ type: 'error', title: 'Could not restore this conversation.' });
            });
          }}
        >
          <ArchiveRestore />
          Restore
        </Button>
      )}
    </div>
  );
}

export function ConversationHeader({
  session,
  entries,
  activeViewId,
  hasWorkspaces,
  isEmptyConversation,
  clientMode,
  mode,
  onBack,
}: {
  session: Session;
  entries: ReturnType<ConversationViews['getSnapshot']>;
  activeViewId?: string;
  hasWorkspaces: boolean;
  isEmptyConversation: boolean;
  clientMode: ConversationClient['mode'];
  mode: string;
  onBack: () => void;
}) {
  const { mobile, collapsed, drawer, toggleSidebar, panels, activePanel, togglePanel } =
    useLayout();
  return (
    <header className="shrink-0 border-b px-3 pt-2 md:px-5">
      <div className="flex min-h-8 items-start gap-2">
        <ShellButton
          data-sidebar-toggle
          size="icon"
          label={
            mobile ? 'Back to Chats' : drawer || collapsed ? 'Open sidebar' : 'Collapse sidebar'
          }
          onClick={mobile ? onBack : toggleSidebar}
        >
          {mobile ? <ArrowLeft /> : <PanelLeft />}
        </ShellButton>
        <div className="flex min-h-8 min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <h1
            className={
              mobile
                ? 'flex min-h-11 min-w-0 items-center truncate text-sm font-semibold'
                : 'min-w-0 py-1.5 text-sm font-semibold [overflow-wrap:anywhere] break-words'
            }
          >
            {isEmptyConversation ? 'Chats' : sessionTitle(session)}
          </h1>
          {clientMode === 'connected' && !session.isDraft && session.agentPresetName ? (
            <span className="min-w-0 py-1.5 text-sm text-muted-foreground">
              Agent · {session.agentPresetName}
              {session.agentPresetVersion && ` · v${session.agentPresetVersion}`}
            </span>
          ) : clientMode === 'demo' && !mobile && !isEmptyConversation ? (
            <span className="min-w-0 py-1.5 text-sm text-muted-foreground">{mode}</span>
          ) : null}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {hasWorkspaces &&
            panels.map((panel) => (
              <ShellButton
                key={panel.id}
                size="icon"
                label={`${activePanel === panel.id ? 'Close' : 'Open'} ${panel.label}`}
                hint={panel.unavailable ? `${panel.label} is not available yet` : undefined}
                hintSide={panel.unavailable ? 'bottom' : undefined}
                disabled={panel.unavailable}
                focusableWhenDisabled={panel.unavailable}
                aria-expanded={activePanel === panel.id}
                onClick={() => togglePanel(panel.id)}
              >
                <PanelRight />
              </ShellButton>
            ))}
        </div>
      </div>
      {hasWorkspaces && entries.length > 1 && (
        <PaneTabsList railClassName="mt-1" aria-label="Conversation views" className="gap-4">
          {entries.map((entry) => (
            <ConversationViewTab
              key={entry.id}
              entry={entry}
              session={session}
              selected={entry.id === activeViewId}
            />
          ))}
        </PaneTabsList>
      )}
    </header>
  );
}

const viewIntentDelayMs = 50;

function ConversationViewTab({
  entry,
  session,
  selected,
}: {
  entry: ConversationView;
  session: Session;
  selected: boolean;
}) {
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timerRef.current), [session.id, selected]);

  function cancelPreparation() {
    window.clearTimeout(timerRef.current);
  }

  function prepareOnIntent() {
    const prepare = entry.prepare;
    if (!prepare || selected) {
      return;
    }

    cancelPreparation();
    timerRef.current = window.setTimeout(() => prepare(session), viewIntentDelayMs);
  }

  return (
    <TabsTrigger
      value={entry.id}
      className="touch-target max-md:flex-none"
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') {
          prepareOnIntent();
        }
      }}
      onPointerLeave={cancelPreparation}
      onFocus={(event) => {
        if (event.currentTarget.matches(':focus-visible')) {
          prepareOnIntent();
        }
      }}
      onBlur={cancelPreparation}
    >
      {entry.label}
    </TabsTrigger>
  );
}
