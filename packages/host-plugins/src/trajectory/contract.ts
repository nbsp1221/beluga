import type { Provider } from '@earendil-works/pi-ai';

export const primaryAgentName = 'BelugaPresetAgent';

export interface TrajectoryService {
  bindModelContext(
    contextWindow: (providerId: string, modelId: string) => number | undefined,
  ): void;
  observeProvider(provider: Provider): Provider;
  recordAcceptedInput(sessionId: string, submissionId: string, text: string): void;
}

declare module '@workspace/runtime' {
  interface Services {
    trajectory: TrajectoryService;
  }
}
