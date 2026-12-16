import { BelugaMark } from '@workspace/ui/components/beluga-mark';
import { Spinner } from '@workspace/ui/components/spinner';

const recoveryMessages = new Map([
  ['listener', 'Beluga could not open its local network listener.'],
  ['resources', 'Beluga could not load the local Host files or data.'],
  ['process', 'The local Host stopped unexpectedly.'],
  ['timeout', 'The local Host took too long to start.'],
  ['window', 'Beluga could not open its app window.'],
]);

export default function App() {
  const reason = new URLSearchParams(window.location.search).get('reason') ?? '';
  if (!reason) {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-background px-6 text-foreground">
        <span className="grid size-10 place-items-center rounded-xl bg-primary text-primary-foreground">
          <BelugaMark className="size-6 text-current" />
        </span>
        <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Spinner className="size-3.5" aria-hidden="true" />
          <span>Starting Beluga…</span>
        </div>
      </main>
    );
  }
  const message = recoveryMessages.get(reason);
  return (
    <main className="mx-auto flex max-w-md flex-col gap-2 px-6 py-8">
      <h1 className="flex items-center gap-2 text-2xl font-semibold">
        <BelugaMark />
        Beluga could not start
      </h1>
      {message && <p className="text-sm text-muted-foreground">{message}</p>}
      <p className="text-sm text-muted-foreground">Exit Beluga from the tray and open it again.</p>
    </main>
  );
}
