import type { Provider } from '@earendil-works/pi-ai';
import type { AttachmentSummary } from '@workspace/protocol/host';

export const primaryAgentName = 'BelugaPresetAgent';

export interface TrajectoryService {
  bindModelContext(
    contextWindow: (providerId: string, modelId: string) => number | undefined,
  ): void;
  observeProvider(provider: Provider): Provider;
  recordAcceptedInput(
    sessionId: string,
    submissionId: string,
    text: string,
    attachments?: readonly AttachmentSummary[],
  ): void;
  deleteSession(sessionId: string): void;
}

declare module '@workspace/runtime' {
  interface Services {
    trajectory: TrajectoryService;
  }
}
