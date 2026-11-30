export interface HarnessService {
  abortConversations(): Promise<void>;
}

declare module '@workspace/runtime' {
  interface Services {
    harness: HarnessService;
  }
}
