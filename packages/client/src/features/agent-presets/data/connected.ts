import { QueryClient, isCancelledError } from '@tanstack/query-core';
import {
  AGENT_PRESETS_PATH,
  type AgentPresets,
  agentPresetSchema,
  agentPresetsSchema,
  defaultAgentPresetSchema,
} from '@workspace/protocol/host';
import type { HostRequest } from '../../../transport/host-http.js';
import type { AgentPresetsClient } from '../contract.js';

const queryKey = ['agent-presets'] as const;

export function createConnectedAgentPresets(
  request: HostRequest,
  initial: AgentPresets,
  queryClient: QueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  }),
): AgentPresetsClient {
  queryClient.setQueryDefaults(queryKey, { gcTime: Infinity });
  queryClient.setQueryData(queryKey, initial);

  const getSnapshot = () => queryClient.getQueryData<AgentPresets>(queryKey) ?? initial;

  const subscribe = (listener: () => void) => {
    let previous = getSnapshot();
    return queryClient.getQueryCache().subscribe(() => {
      const next = getSnapshot();
      if (next !== previous) {
        previous = next;
        listener();
      }
    });
  };

  const refresh = async () => {
    try {
      await queryClient.fetchQuery({
        queryKey,
        staleTime: 0,
        queryFn: async () => agentPresetsSchema.parse(await request(AGENT_PRESETS_PATH)),
      });
    } catch (error) {
      if (!isCancelledError(error)) {
        throw error;
      }
    }
  };

  return {
    getSnapshot,
    subscribe,
    refresh,
    async setDefault(presetId) {
      const saved = defaultAgentPresetSchema.parse(
        await request(`${AGENT_PRESETS_PATH}/default`, { presetId }, 'PUT'),
      );
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<AgentPresets>(queryKey, (current = initial) => ({
        ...current,
        defaultPresetId: saved.presetId,
      }));
    },
    async save(definition, previous) {
      const saved = agentPresetSchema.parse(
        await (previous
          ? request(
              `${AGENT_PRESETS_PATH}/${encodeURIComponent(previous.id)}`,
              { ...definition, version: previous.version },
              'PUT',
            )
          : request(AGENT_PRESETS_PATH, definition)),
      );
      // Cancel any catalog refresh started before the mutation returned.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<AgentPresets>(queryKey, (current = initial) => ({
        ...current,
        presets: previous
          ? current.presets.map((preset) => (preset.id === saved.id ? saved : preset))
          : [...current.presets, saved],
      }));
      return saved;
    },
  };
}
