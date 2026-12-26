import {
  type McpServerCreateInput,
  type McpServerSummary,
  type McpServerUpdateInput,
  mcpEnvKeySchema,
  mcpHeaderKeySchema,
  mcpHttpUrlSchema,
  mcpServerNameSchema,
} from '@workspace/protocol/host';
import { Button } from '@workspace/ui/components/button';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@workspace/ui/components/field';
import { Input } from '@workspace/ui/components/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@workspace/ui/components/select';
import { Spinner } from '@workspace/ui/components/spinner';
import { Textarea } from '@workspace/ui/components/textarea';
import { Plus, Trash2 } from 'lucide-react';
import { type RefObject, useId, useState } from 'react';

type TransportKind = McpServerSummary['transport'];

interface KeyValueRow {
  id: number;
  key: string;
  value: string;
  saved: boolean;
}

const transportLabels: Record<TransportKind, string> = {
  'stdio': 'Local command (stdio)',
  'streamable-http': 'Remote server (Streamable HTTP)',
};

function initialKeyValueRows(keys: readonly string[]): KeyValueRow[] {
  return keys.map((key, index) => ({
    id: index + 1,
    key,
    value: '',
    saved: true,
  }));
}

function collectSecrets(kind: TransportKind, activeRows: readonly KeyValueRow[], editing: boolean) {
  const keySchema = kind === 'stdio' ? mcpEnvKeySchema : mcpHeaderKeySchema;
  const entries: Record<string, string> = {};
  const keepKeys: string[] = [];
  const seen = new Set<string>();

  for (const row of activeRows) {
    const trimmedKey = row.key.trim();
    if (!trimmedKey && !row.value) {
      continue;
    }
    const parsedKey = keySchema.safeParse(trimmedKey);
    if (!parsedKey.success) {
      return { error: parsedKey.error.issues[0]?.message ?? 'Invalid key name.' };
    }
    const dedupeKey = kind === 'streamable-http' ? parsedKey.data.toLowerCase() : parsedKey.data;
    if (seen.has(dedupeKey)) {
      return {
        error:
          kind === 'stdio'
            ? `Duplicate environment variable: ${parsedKey.data}.`
            : `Duplicate HTTP header: ${parsedKey.data}.`,
      };
    }
    seen.add(dedupeKey);

    if (editing && row.saved && row.value === '') {
      keepKeys.push(parsedKey.data);
    } else {
      entries[parsedKey.data] = row.value;
    }
  }

  return { entries, keepKeys };
}

function SecretEntriesField({
  transport,
  rows,
  busy,
  onAdd,
  onUpdate,
  onRemove,
}: {
  transport: TransportKind;
  rows: readonly KeyValueRow[];
  busy: boolean;
  onAdd: () => void;
  onUpdate: (rowId: number, patch: Partial<Pick<KeyValueRow, 'key' | 'value'>>) => void;
  onRemove: (rowId: number) => void;
}) {
  return (
    <Field>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel>
          {transport === 'stdio' ? 'Environment variables (optional)' : 'HTTP headers (optional)'}
        </FieldLabel>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="touch-target"
          disabled={busy || rows.length >= 64}
          onClick={onAdd}
        >
          <Plus data-icon="inline-start" />
          {transport === 'stdio' ? 'Add variable' : 'Add header'}
        </Button>
      </div>
      {rows.length > 0 && (
        <div className="flex flex-col gap-2">
          {rows.map((row) => (
            <div key={row.id} className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                aria-label={transport === 'stdio' ? 'Variable name' : 'Header name'}
                value={row.key}
                disabled={busy}
                placeholder={transport === 'stdio' ? 'GITHUB_TOKEN' : 'Authorization'}
                className="sm:w-44 sm:shrink-0"
                onChange={(event) => onUpdate(row.id, { key: event.target.value })}
              />
              <Input
                aria-label={transport === 'stdio' ? 'Variable value' : 'Header value'}
                type="password"
                autoComplete="off"
                value={row.value}
                disabled={busy}
                placeholder={
                  row.saved
                    ? 'Saved on Host — leave blank to keep'
                    : transport === 'stdio'
                      ? 'Value'
                      : 'Bearer ...'
                }
                className="min-w-0 flex-1"
                onChange={(event) => onUpdate(row.id, { value: event.target.value })}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="touch-target shrink-0 self-end sm:self-center"
                disabled={busy}
                aria-label={`Remove ${row.key || 'entry'}`}
                onClick={() => onRemove(row.id)}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          ))}
        </div>
      )}
      <FieldDescription>
        {transport === 'stdio'
          ? 'Stored on the Host separately from settings and redacted from errors.'
          : 'Sent with every MCP request and stored securely on the Host.'}
      </FieldDescription>
    </Field>
  );
}

export function McpServerForm({
  initial,
  busy,
  firstInputRef,
  onCancel,
  onCreate,
  onUpdate,
}: {
  initial?: McpServerSummary;
  busy: boolean;
  firstInputRef: RefObject<HTMLInputElement | null>;
  onCancel: () => void;
  onCreate: (input: McpServerCreateInput) => Promise<void>;
  onUpdate: (name: string, input: McpServerUpdateInput) => Promise<void>;
}) {
  const id = useId();
  const editing = initial !== undefined;
  const [transport, setTransport] = useState<TransportKind>(initial?.transport ?? 'stdio');
  const [name, setName] = useState(initial?.name ?? '');
  const [command, setCommand] = useState(initial?.transport === 'stdio' ? initial.command : '');
  const [argsText, setArgsText] = useState(
    initial?.transport === 'stdio' ? initial.args.join('\n') : '',
  );
  const [cwd, setCwd] = useState(initial?.transport === 'stdio' ? (initial.cwd ?? '') : '');
  const [url, setUrl] = useState(initial?.transport === 'streamable-http' ? initial.url : '');
  const [envRows, setEnvRows] = useState<KeyValueRow[]>(() =>
    initial?.transport === 'stdio' ? initialKeyValueRows(initial.envKeys) : [],
  );
  const [headerRows, setHeaderRows] = useState<KeyValueRow[]>(() =>
    initial?.transport === 'streamable-http' ? initialKeyValueRows(initial.headerKeys) : [],
  );
  const [nextRowId, setNextRowId] = useState(100);
  const [validationError, setValidationError] = useState('');

  const rows = transport === 'stdio' ? envRows : headerRows;
  const setRows = transport === 'stdio' ? setEnvRows : setHeaderRows;

  function addRow() {
    setRows((current) => [...current, { id: nextRowId, key: '', value: '', saved: false }]);
    setNextRowId((value) => value + 1);
  }

  function updateRow(rowId: number, patch: Partial<Pick<KeyValueRow, 'key' | 'value'>>) {
    setRows((current) =>
      current.map((row) =>
        row.id === rowId
          ? {
              ...row,
              ...patch,
              saved: patch.key !== undefined && patch.key !== row.key ? false : row.saved,
            }
          : row,
      ),
    );
    if (validationError) {
      setValidationError('');
    }
  }

  function removeRow(rowId: number) {
    setRows((current) => current.filter((row) => row.id !== rowId));
    if (validationError) {
      setValidationError('');
    }
  }

  function handleSubmit() {
    setValidationError('');
    if (!editing) {
      const parsedName = mcpServerNameSchema.safeParse(name);
      if (!parsedName.success) {
        setValidationError(parsedName.error.issues[0]?.message ?? 'Invalid server name.');
        return;
      }
    }

    const collected = collectSecrets(transport, rows, editing);
    if ('error' in collected) {
      setValidationError(collected.error ?? 'Check the key-value entries.');
      return;
    }

    if (transport === 'stdio') {
      const trimmedCommand = command.trim();
      if (!trimmedCommand) {
        setValidationError('Enter the command to launch this MCP server.');
        return;
      }
      const args = argsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const trimmedCwd = cwd.trim();
      const base = {
        transport: 'stdio' as const,
        command: trimmedCommand,
        args,
        ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
        ...(Object.keys(collected.entries).length ? { env: collected.entries } : {}),
      };
      void (editing
        ? onUpdate(initial.name, { ...base, keepEnvKeys: collected.keepKeys })
        : onCreate({ ...base, name: name.trim(), enabled: true }));
      return;
    }

    const parsedUrl = mcpHttpUrlSchema.safeParse(url.trim());
    if (!parsedUrl.success) {
      setValidationError(parsedUrl.error.issues[0]?.message ?? 'Enter a valid HTTP or HTTPS URL.');
      return;
    }
    const base = {
      transport: 'streamable-http' as const,
      url: parsedUrl.data,
      ...(Object.keys(collected.entries).length ? { headers: collected.entries } : {}),
    };
    void (editing
      ? onUpdate(initial.name, { ...base, keepHeaderKeys: collected.keepKeys })
      : onCreate({ ...base, name: name.trim(), enabled: true }));
  }

  return (
    <form
      className="flex min-w-0 flex-col gap-5 rounded-lg border p-4"
      onSubmit={(event) => {
        event.preventDefault();
        handleSubmit();
      }}
    >
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium">
          {editing ? `Edit ${initial.name}` : 'Add MCP server'}
        </h3>
        <FieldDescription>
          {editing
            ? 'Update connection settings. Saved secret values stay on the Host unless replaced or removed.'
            : 'Connect a local stdio command or a remote Streamable HTTP MCP endpoint.'}
        </FieldDescription>
      </div>

      <FieldGroup>
        <Field>
          <FieldLabel htmlFor={`${id}-name`}>Server name</FieldLabel>
          <Input
            ref={editing ? undefined : firstInputRef}
            id={`${id}-name`}
            name="name"
            value={name}
            disabled={editing || busy}
            required
            maxLength={32}
            placeholder="github"
            autoFocus={!editing}
            onChange={(event) => {
              setName(event.target.value);
              if (validationError) {
                setValidationError('');
              }
            }}
          />
          <FieldDescription>
            {editing
              ? 'Server names cannot be changed after creation so tool names stay stable.'
              : 'Used as the tool namespace (mcp__<name>__<tool>). Letters, numbers, hyphens, and underscores.'}
          </FieldDescription>
        </Field>

        <Field>
          <FieldLabel htmlFor={`${id}-transport`}>Transport</FieldLabel>
          <Select
            value={transport}
            items={transportLabels}
            disabled={busy}
            onValueChange={(value) => {
              if (value === 'stdio' || value === 'streamable-http') {
                setTransport(value);
                setValidationError('');
              }
            }}
          >
            <SelectTrigger id={`${id}-transport`} className="touch-target w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" alignItemWithTrigger={false}>
              <SelectGroup>
                {Object.entries(transportLabels).map(([value, label]) => (
                  <SelectItem key={value} value={value} className="touch-target">
                    {label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>

        {transport === 'stdio' ? (
          <>
            <Field>
              <FieldLabel htmlFor={`${id}-command`}>Command</FieldLabel>
              <Input
                ref={editing ? firstInputRef : undefined}
                id={`${id}-command`}
                name="command"
                value={command}
                disabled={busy}
                required
                placeholder="npx"
                autoFocus={editing}
                onChange={(event) => {
                  setCommand(event.target.value);
                  if (validationError) {
                    setValidationError('');
                  }
                }}
              />
            </Field>

            <Field>
              <FieldLabel htmlFor={`${id}-args`}>Arguments (optional)</FieldLabel>
              <Textarea
                id={`${id}-args`}
                name="args"
                value={argsText}
                disabled={busy}
                rows={3}
                placeholder={'-y\n@modelcontextprotocol/server-everything'}
                onChange={(event) => setArgsText(event.target.value)}
              />
              <FieldDescription>Enter one argument per line.</FieldDescription>
            </Field>

            <Field>
              <FieldLabel htmlFor={`${id}-cwd`}>Working directory (optional)</FieldLabel>
              <Input
                id={`${id}-cwd`}
                name="cwd"
                value={cwd}
                disabled={busy}
                placeholder="Default Host working directory"
                onChange={(event) => setCwd(event.target.value)}
              />
            </Field>
          </>
        ) : (
          <Field>
            <FieldLabel htmlFor={`${id}-url`}>Endpoint URL</FieldLabel>
            <Input
              ref={editing ? firstInputRef : undefined}
              id={`${id}-url`}
              name="url"
              type="url"
              value={url}
              disabled={busy}
              required
              placeholder="https://mcp.example.com/mcp"
              autoFocus={editing}
              onChange={(event) => {
                setUrl(event.target.value);
                if (validationError) {
                  setValidationError('');
                }
              }}
            />
          </Field>
        )}

        <SecretEntriesField
          transport={transport}
          rows={rows}
          busy={busy}
          onAdd={addRow}
          onUpdate={updateRow}
          onRemove={removeRow}
        />
      </FieldGroup>

      {validationError && <FieldError>{validationError}</FieldError>}

      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          className="touch-target"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button type="submit" className="touch-target" disabled={busy}>
          {busy && <Spinner data-icon="inline-start" />}
          {editing ? 'Save changes' : 'Save & connect'}
        </Button>
      </div>
    </form>
  );
}
