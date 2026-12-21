import type { AgentPreset, AgentPresetInput } from '@workspace/protocol/host';
import { HostRequestError } from '../../transport/host-http.js';
import type { AgentPresetsClient } from './contract.js';

export const blankPreset: AgentPresetInput = {
  name: '',
  description: '',
  instructions: '',
  capabilities: [],
};

export function draftFromPreset(preset: AgentPreset): AgentPresetInput {
  const { name, description, instructions, capabilities } = preset;
  return { name, description, instructions, capabilities: [...capabilities] };
}

export function isPresetDraftDirty(
  original: AgentPreset | undefined,
  draft: AgentPresetInput,
): boolean {
  const base = original ? draftFromPreset(original) : blankPreset;
  return (
    draft.name !== base.name ||
    draft.description !== base.description ||
    draft.instructions !== base.instructions ||
    draft.capabilities.length !== base.capabilities.length ||
    draft.capabilities.some((capability, index) => capability !== base.capabilities[index])
  );
}

export interface PresetEditorDraftState {
  editorOpen: boolean;
  original?: AgentPreset;
  draft: AgentPresetInput;
  revision: number;
  saving: boolean;
  conflict: boolean;
  error: string;
  status: string;
}

export interface PresetEditorDraftStore {
  getSnapshot(this: void): PresetEditorDraftState;
  subscribe(this: void, listener: () => void): () => void;
  openPreset(preset?: AgentPreset): void;
  reloadPreset(preset: AgentPreset): void;
  closeEditor(): void;
  duplicate(): void;
  setDraft(draft: AgentPresetInput): void;
  setError(error: string): void;
  setStatus(status: string): void;
  save(client: AgentPresetsClient): Promise<void>;
  onUnmount(): void;
}

const initialState: PresetEditorDraftState = {
  editorOpen: false,
  original: undefined,
  draft: blankPreset,
  revision: 0,
  saving: false,
  conflict: false,
  error: '',
  status: '',
};

export function createPresetEditorDraftStore(): PresetEditorDraftStore {
  let state: PresetEditorDraftState = initialState;
  const listeners = new Set<() => void>();

  function publish(next: PresetEditorDraftState) {
    if (next !== state) {
      state = next;
      listeners.forEach((listener) => listener());
    }
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    openPreset(preset) {
      if (state.saving) {
        return;
      }
      if (
        preset?.id === state.original?.id &&
        !state.conflict &&
        (preset?.version === state.original?.version ||
          isPresetDraftDirty(state.original, state.draft))
      ) {
        publish({ ...state, editorOpen: true });
        return;
      }
      publish({
        ...state,
        editorOpen: true,
        original: preset,
        draft: preset ? draftFromPreset(preset) : blankPreset,
        revision: state.revision + 1,
        conflict: false,
        error: '',
        status: '',
      });
    },
    reloadPreset(preset) {
      if (state.saving) {
        return;
      }
      publish({
        ...state,
        editorOpen: true,
        original: preset,
        draft: draftFromPreset(preset),
        revision: state.revision + 1,
        conflict: false,
        error: '',
        status: '',
      });
    },
    closeEditor() {
      if (state.saving) {
        return;
      }
      publish({ ...state, editorOpen: false, error: '', status: '' });
    },
    duplicate() {
      if (state.saving) {
        return;
      }
      publish({
        ...state,
        original: undefined,
        draft: { ...state.draft, name: `Copy of ${state.draft.name}`.slice(0, 80) },
        revision: state.revision + 1,
        conflict: false,
        error: '',
        status: '',
      });
    },
    setDraft(draft) {
      if (state.saving) {
        return;
      }
      publish({ ...state, draft, status: '' });
    },
    setError(error) {
      publish({ ...state, error });
    },
    setStatus(status) {
      publish({ ...state, status });
    },
    async save(client) {
      if (state.saving) {
        return;
      }
      const submittedRevision = state.revision;
      const submittedDraft = state.draft;
      const submittedOriginal = state.original;
      publish({ ...state, saving: true, error: '', status: '' });
      try {
        const saved = await client.save(submittedDraft, submittedOriginal);
        if (state.revision !== submittedRevision) {
          publish({ ...state, saving: false });
          return;
        }
        publish({
          ...state,
          original: saved,
          saving: false,
          conflict: false,
          status: 'Preset saved.',
        });
      } catch (error) {
        const isConflict = error instanceof HostRequestError && error.status === 409;
        if (isConflict) {
          void client.refresh().catch(() => undefined);
        }
        if (state.revision !== submittedRevision) {
          publish({ ...state, saving: false });
          return;
        }
        publish({
          ...state,
          saving: false,
          conflict: isConflict ? true : state.conflict,
          error: error instanceof Error ? error.message : 'Could not save the agent preset.',
        });
      }
    },
    onUnmount() {
      if (state.saving) {
        return;
      }
      if (state.conflict) {
        publish({
          ...initialState,
          revision: state.revision + 1,
        });
        return;
      }
      if (!isPresetDraftDirty(state.original, state.draft)) {
        publish({ ...state, editorOpen: false, error: '', status: '' });
      }
    },
  };
}
