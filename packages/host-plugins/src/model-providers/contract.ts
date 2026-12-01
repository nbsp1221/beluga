import type { Provider } from '@earendil-works/pi-ai';
import type {
  ConnectProvider,
  ModelOption,
  ProviderConnection,
  RunSettings,
} from '@workspace/protocol/host';

export interface ModelProviders {
  contextWindow(this: void, providerId: string, modelId: string): number | undefined;
  list(): Promise<ProviderConnection[]>;
  connect(input: ConnectProvider): Promise<void>;
  setCodexConnected(connected: boolean): void | Promise<void>;
  disconnect(id: string): Promise<boolean>;
  close(): void;
}

export type OpenModelProviders = (register: (provider: Provider) => void) => ModelProviders;

export class ProviderConnectionError extends Error {}

export interface ModelProvidersService {
  availableModels(): Promise<ModelOption[]>;
  supportsRunSettings(settings: RunSettings): Promise<boolean>;
  contextWindow(this: void, providerId: string, modelId: string): number | undefined;
}

declare module '@workspace/runtime' {
  interface Services {
    hostModelProviders: ModelProvidersService;
  }
}
