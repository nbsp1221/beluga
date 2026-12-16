import { spawn } from 'node:child_process';
import { type SshBootstrapStage, sshBootstrapStageSchema } from '@workspace/protocol/host';
import { SshError, classifySshStderr, resolveSshBinary } from './ssh-tunnel.js';

export const BELUGA_REMOTE_PACKAGE = '@retn0/beluga@preview';
const BEGIN_MARKER = '__BELUGA_BOOTSTRAP_BEGIN__';
const END_MARKER = '__BELUGA_BOOTSTRAP_END__';
const SESSION_BEGIN_MARKER = '__BELUGA_SESSION_BEGIN__';
const SESSION_END_MARKER = '__BELUGA_SESSION_END__';
const STAGE_PREFIX = '__BELUGA_STAGE__:';
const maxOutputBytes = 64 * 1024;
const bootstrapTimeoutMs = 120_000;

export type SshBootstrapResult =
  | {
      outcome: 'ready';
      remoteBind: string;
      remoteOrigin: string;
      remoteVersion?: string;
      sessionToken: string;
      sessionMaxAge: number;
      lingerEnabled?: boolean;
    }
  | {
      outcome: 'consent_required';
      nodeVersion: string;
      installDir: string;
      packageSpec: string;
    }
  | {
      outcome: 'node_missing';
      nodeVersion?: string;
      platform?: string;
      arch?: string;
    };

export function buildSshBootstrapArgs(host: string): string[] {
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '--',
    host,
    'sh',
    '-s',
  ];
}

const REMOTE_BOOTSTRAP_BODY = [
  `BELUGA_DATA_DIR="\${XDG_DATA_HOME:-$HOME/.local/share}/beluga"`,
  'BELUGA_CLI_DIR="$BELUGA_DATA_DIR/cli"',
  '',
  'emit_stage() {',
  `  printf '%s%s:%s\\n' '${STAGE_PREFIX}' "$1" "$2"`,
  '}',
  '',
  'json_escape() {',
  "  printf '%s' \"$1\" | tr '\\t\\r\\n' '   ' | sed 's/\\\\/\\\\\\\\/g; s/\"/\\\\\"/g'",
  '}',
  '',
  'emit_json() {',
  `  printf '%s\\n%s\\n%s\\n' '${BEGIN_MARKER}' "$1" '${END_MARKER}'`,
  '}',
  '',
  'emit_stage probing "Checking Node.js and Beluga on remote host…"',
  '',
  'add_path() {',
  '  if [ -d "$1" ]; then',
  '    case ":$PATH:" in',
  '      *":$1:"*) ;;',
  '      *) PATH="$1:$PATH" ;;',
  '    esac',
  '  fi',
  '}',
  '',
  'add_path "/opt/homebrew/bin"',
  'add_path "/usr/local/bin"',
  'add_path "$HOME/.local/bin"',
  'add_path "$HOME/.npm-global/bin"',
  'add_path "$HOME/.asdf/shims"',
  'add_path "$HOME/.local/share/fnm/aliases/default/bin"',
  'add_path "$HOME/.fnm/current/bin"',
  'add_path "$HOME/.volta/bin"',
  'add_path "$HOME/.local/share/mise/shims"',
  'add_path "$BELUGA_CLI_DIR/node_modules/.bin"',
  '',
  '# Check nvm-managed Node 24+ without sourcing slow shell scripts.',
  'if [ -d "$HOME/.nvm/versions/node" ]; then',
  '  BEST_NVM=""',
  '  BEST_MAJOR=0',
  '  for dir in "$HOME/.nvm/versions/node"/v*; do',
  '    [ -x "$dir/bin/node" ] || continue',
  `    ver="\${dir##*/v}"`,
  `    major="\${ver%%.*}"`,
  '    case "$major" in',
  "      ''|*[!0-9]*) continue ;;",
  '    esac',
  '    if [ "$major" -ge 24 ] && [ "$major" -ge "$BEST_MAJOR" ]; then',
  '      BEST_MAJOR="$major"',
  '      BEST_NVM="$dir/bin"',
  '    fi',
  '  done',
  '  if [ -n "$BEST_NVM" ]; then',
  '    add_path "$BEST_NVM"',
  '  fi',
  'fi',
  'export PATH',
  '',
  'find_node24() {',
  '  if command -v node >/dev/null 2>&1; then',
  '    NODE_VER=$(node -p "process.versions.node" 2>/dev/null || true)',
  `    NODE_MAJOR="\${NODE_VER%%.*}"`,
  '    case "$NODE_MAJOR" in',
  "      ''|*[!0-9]*) NODE_MAJOR=0 ;;",
  '    esac',
  '    if [ "$NODE_MAJOR" -ge 24 ]; then',
  '      printf \'%s\' "$NODE_VER"',
  '      return 0',
  '    fi',
  '  fi',
  '  return 1',
  '}',
  '',
  'probe_host() {',
  '  if command -v node >/dev/null 2>&1; then',
  '    node -e "fetch(\'http://\' + process.argv[1] + \':\' + process.argv[2] + \'/api/status\').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" "$REMOTE_BIND" "$BELUGA_PORT" >/dev/null 2>&1 && return 0',
  '  elif command -v curl >/dev/null 2>&1; then',
  '    curl -fsS --max-time 2 "http://$REMOTE_BIND:$BELUGA_PORT/api/status" >/dev/null 2>&1 && return 0',
  '  fi',
  '  return 1',
  '}',
  '',
  'REMOTE_BIND="127.0.0.1"',
  'REMOTE_ORIGIN="http://127.0.0.1:$BELUGA_PORT"',
  'HAS_SYSTEMD=0',
  'SVC_LOAD=""',
  'SVC_ACTIVE=""',
  'SVC_PORT=8917',
  'if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then',
  '  HAS_SYSTEMD=1',
  '  SVC_LOAD=$(systemctl --user show -p LoadState --value beluga.service 2>/dev/null || true)',
  '  SVC_ACTIVE=$(systemctl --user show -p ActiveState --value beluga.service 2>/dev/null || true)',
  '  SVC_ENV=$(systemctl --user show -p Environment --value beluga.service 2>/dev/null || true)',
  '  SVC_ORIGIN=""',
  '  SVC_BIND=""',
  '  for pair in $SVC_ENV; do',
  '    case "$pair" in',
  '      PORT=*)',
  `        SVC_PORT="\${pair#PORT=}"`,
  '        ;;',
  '      BELUGA_ORIGIN=*)',
  `        SVC_ORIGIN="\${pair#BELUGA_ORIGIN=}"`,
  '        ;;',
  '      BELUGA_BIND=*)',
  `        SVC_BIND="\${pair#BELUGA_BIND=}"`,
  '        ;;',
  '    esac',
  '  done',
  '  if [ "$BELUGA_PORT" = "$SVC_PORT" ]; then',
  '    if [ -n "$SVC_ORIGIN" ]; then',
  '      REMOTE_ORIGIN="$SVC_ORIGIN"',
  '    fi',
  '    if [ -n "$SVC_BIND" ] && [ "$SVC_BIND" != "0.0.0.0" ] && [ "$SVC_BIND" != "::" ] && [ "$SVC_BIND" != "*" ]; then',
  '      REMOTE_BIND="$SVC_BIND"',
  '    fi',
  '  fi',
  'fi',
  '',
  'LINGER_JSON=""',
  'if command -v loginctl >/dev/null 2>&1; then',
  `  LINGER_VAL=$(loginctl show-user "\${USER:-$(id -un)}" --property=Linger --value 2>/dev/null || true)`,
  '  if [ "$LINGER_VAL" = "yes" ]; then',
  '    LINGER_JSON=\',"lingerEnabled":true\'',
  '  elif [ "$LINGER_VAL" = "no" ]; then',
  '    LINGER_JSON=\',"lingerEnabled":false\'',
  '  fi',
  'fi',
  '',
  'HOST_RUNNING=0',
  'if probe_host; then',
  '  HOST_RUNNING=1',
  'fi',
  '',
  'NODE_VER=""',
  'if NODE_VER=$(find_node24); then',
  '  HAS_NODE24=1',
  'else',
  '  HAS_NODE24=0',
  '  if command -v node >/dev/null 2>&1; then',
  '    NODE_VER=$(node -p "process.versions.node" 2>/dev/null || true)',
  '  fi',
  'fi',
  '',
  'BELUGA_BIN=""',
  'if command -v beluga >/dev/null 2>&1; then',
  '  BELUGA_BIN=$(command -v beluga)',
  'elif [ -x "$BELUGA_CLI_DIR/node_modules/.bin/beluga" ]; then',
  '  BELUGA_BIN="$BELUGA_CLI_DIR/node_modules/.bin/beluga"',
  'fi',
  '',
  'if [ "$HOST_RUNNING" -eq 0 ] && [ "$HAS_NODE24" -eq 0 ]; then',
  '  PLATFORM=$(uname -s 2>/dev/null || true)',
  '  ARCH=$(uname -m 2>/dev/null || true)',
  '  emit_json "{\\"outcome\\":\\"node_missing\\",\\"nodeVersion\\":\\"$(json_escape "$NODE_VER")\\",\\"platform\\":\\"$(json_escape "$PLATFORM")\\",\\"arch\\":\\"$(json_escape "$ARCH")\\"}"',
  '  exit 0',
  'fi',
  '',
  'if [ "$HOST_RUNNING" -eq 0 ] && [ -z "$BELUGA_BIN" ]; then',
  '  if [ "$BELUGA_ALLOW_INSTALL" != "1" ]; then',
  '    emit_json "{\\"outcome\\":\\"consent_required\\",\\"nodeVersion\\":\\"$(json_escape "$NODE_VER")\\",\\"installDir\\":\\"$(json_escape "$BELUGA_CLI_DIR")\\",\\"packageSpec\\":\\"$(json_escape "$BELUGA_PKG")\\"}"',
  '    exit 0',
  '  fi',
  '  emit_stage installing "Installing $BELUGA_PKG…"',
  '  mkdir -p "$BELUGA_CLI_DIR"',
  '  if ! command -v npm >/dev/null 2>&1; then',
  '    printf \'npm was not found alongside Node.js %s.\\n\' "$NODE_VER" >&2',
  '    exit 1',
  '  fi',
  '  npm install --prefix "$BELUGA_CLI_DIR" --no-audit --no-fund "$BELUGA_PKG" >&2',
  '  BELUGA_BIN="$BELUGA_CLI_DIR/node_modules/.bin/beluga"',
  '  if [ ! -x "$BELUGA_BIN" ]; then',
  "    printf 'Beluga CLI was not found after installation.\\n' >&2",
  '    exit 1',
  '  fi',
  'fi',
  '',
  'if [ "$HOST_RUNNING" -eq 0 ]; then',
  '  emit_stage starting "Starting Beluga Host…"',
  '  if [ "$BELUGA_PORT" -eq 8917 ] && [ "$HAS_SYSTEMD" -eq 1 ]; then',
  '    if [ "$SVC_LOAD" = "loaded" ]; then',
  '      if [ "$SVC_PORT" != "$BELUGA_PORT" ]; then',
  '        printf \'beluga.service is configured for port %s. Connect on port %s or update beluga.service manually.\\n\' "$SVC_PORT" "$SVC_PORT" >&2',
  '        exit 1',
  '      fi',
  '      case "$SVC_ACTIVE" in',
  '        active)',
  '          printf \'beluga.service is already active but did not respond on %s:%s. Check systemctl --user status beluga.service.\\n\' "$REMOTE_BIND" "$BELUGA_PORT" >&2',
  '          exit 1',
  '          ;;',
  '        activating|reloading)',
  '          ;;',
  '        *)',
  '          systemctl --user start beluga.service >&2',
  '          ;;',
  '      esac',
  '    else',
  '      "$BELUGA_BIN" service install >&2',
  '    fi',
  '  else',
  '    mkdir -m 700 -p "$BELUGA_DATA_DIR"',
  '    if [ ! -f "$BELUGA_DATA_DIR/access-code.json" ]; then',
  '      "$BELUGA_BIN" auth init --data-dir "$BELUGA_DATA_DIR" >/dev/null 2>&1 || true',
  '    fi',
  '    nohup "$BELUGA_BIN" serve --port "$BELUGA_PORT" --data-dir "$BELUGA_DATA_DIR" >> "$BELUGA_DATA_DIR/host.log" 2>&1 </dev/null &',
  '  fi',
  '',
  '  READY=0',
  '  i=0',
  '  while [ "$i" -lt 60 ]; do',
  '    if probe_host; then',
  '      READY=1',
  '      break',
  '    fi',
  '    sleep 0.25',
  '    i=$((i + 1))',
  '  done',
  '  if [ "$READY" -ne 1 ]; then',
  '    printf \'Beluga Host did not respond on 127.0.0.1:%s after startup.\\n\' "$BELUGA_PORT" >&2',
  '    if [ -f "$BELUGA_DATA_DIR/host.log" ]; then',
  '      tail -n 20 "$BELUGA_DATA_DIR/host.log" >&2 || true',
  '    fi',
  '    exit 1',
  '  fi',
  'fi',
  '',
  'REMOTE_VERSION=""',
  'if [ -n "$BELUGA_BIN" ]; then',
  '  REMOTE_VERSION=$("$BELUGA_BIN" --version 2>/dev/null | head -n 1 || true)',
  'fi',
  '',
  'emit_stage authenticating "Authenticating over SSH…"',
  'if [ -z "$BELUGA_BIN" ]; then',
  "  printf 'Beluga CLI was not found on the remote host to create an SSH session.\\n' >&2",
  '  exit 1',
  'fi',
  'if ! RAW_SESSION=$("$BELUGA_BIN" auth ssh-session --origin "$REMOTE_ORIGIN" --data-dir "$BELUGA_DATA_DIR"); then',
  "  printf 'Remote Beluga CLI failed to create an SSH session. Update Beluga on the remote host and try again.\\n' >&2",
  '  exit 1',
  'fi',
  'if [ -z "$RAW_SESSION" ]; then',
  "  printf 'Remote Beluga CLI returned an invalid SSH session payload.\\n' >&2",
  '  exit 1',
  'fi',
  '',
  'VER_JSON=""',
  'if [ -n "$REMOTE_VERSION" ]; then',
  '  VER_JSON=",\\"remoteVersion\\":\\"$(json_escape "$REMOTE_VERSION")\\""',
  'fi',
  '',
  `printf '%s\\n%s\\n%s\\n' '${SESSION_BEGIN_MARKER}' "$RAW_SESSION" '${SESSION_END_MARKER}'`,
  'emit_json "{\\"outcome\\":\\"ready\\",\\"remoteBind\\":\\"$(json_escape "$REMOTE_BIND")\\",\\"remoteOrigin\\":\\"$(json_escape "$REMOTE_ORIGIN")\\"$VER_JSON$LINGER_JSON}"',
].join('\n');

export function buildRemoteBootstrapScript(options: {
  remotePort: number;
  allowInstall: boolean;
}): string {
  const port = Math.trunc(options.remotePort);
  const allowInstall = options.allowInstall ? '1' : '0';
  return [
    'set -eu',
    'umask 077',
    `BELUGA_PORT=${port}`,
    `BELUGA_ALLOW_INSTALL=${allowInstall}`,
    `BELUGA_PKG='${BELUGA_REMOTE_PACKAGE}'`,
    REMOTE_BOOTSTRAP_BODY,
    '',
  ].join('\n');
}

export function parseBootstrapStdout(stdout: string): SshBootstrapResult {
  const beginIndex = stdout.lastIndexOf(BEGIN_MARKER);
  const endIndex =
    beginIndex >= 0 ? stdout.indexOf(END_MARKER, beginIndex + BEGIN_MARKER.length) : -1;
  if (beginIndex < 0 || endIndex < 0) {
    throw new SshError(
      'Remote SSH bootstrap did not return a valid status payload.',
      502,
      stdout.trim() || undefined,
    );
  }
  const payload = stdout.slice(beginIndex + BEGIN_MARKER.length, endIndex).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new SshError('Remote SSH bootstrap returned malformed JSON.', 502, payload);
  }
  if (!parsed || typeof parsed !== 'object' || !('outcome' in parsed)) {
    throw new SshError('Remote SSH bootstrap returned an unexpected response.', 502, payload);
  }
  const record = parsed as Record<string, unknown>;
  if (record.outcome === 'node_missing') {
    return {
      outcome: 'node_missing',
      nodeVersion:
        typeof record.nodeVersion === 'string' && record.nodeVersion
          ? record.nodeVersion
          : undefined,
      platform:
        typeof record.platform === 'string' && record.platform ? record.platform : undefined,
      arch: typeof record.arch === 'string' && record.arch ? record.arch : undefined,
    };
  }
  if (
    record.outcome === 'consent_required' &&
    typeof record.nodeVersion === 'string' &&
    typeof record.installDir === 'string' &&
    typeof record.packageSpec === 'string'
  ) {
    return {
      outcome: 'consent_required',
      nodeVersion: record.nodeVersion,
      installDir: record.installDir,
      packageSpec: record.packageSpec,
    };
  }
  if (record.outcome === 'ready' && typeof record.remoteOrigin === 'string') {
    const session = parseSessionBlock(stdout);
    if (session) {
      return {
        outcome: 'ready',
        remoteBind:
          typeof record.remoteBind === 'string' && record.remoteBind
            ? record.remoteBind
            : '127.0.0.1',
        remoteOrigin: record.remoteOrigin,
        remoteVersion: typeof record.remoteVersion === 'string' ? record.remoteVersion : undefined,
        sessionToken: session.token,
        sessionMaxAge: session.maxAge,
        lingerEnabled: typeof record.lingerEnabled === 'boolean' ? record.lingerEnabled : undefined,
      };
    }
  }
  throw new SshError('Remote SSH bootstrap returned an incomplete response.', 502, payload);
}

function parseSessionBlock(stdout: string): { token: string; maxAge: number } | undefined {
  const beginIndex = stdout.lastIndexOf(SESSION_BEGIN_MARKER);
  const endIndex =
    beginIndex >= 0
      ? stdout.indexOf(SESSION_END_MARKER, beginIndex + SESSION_BEGIN_MARKER.length)
      : -1;
  if (beginIndex < 0 || endIndex < 0) {
    return undefined;
  }
  const raw = stdout.slice(beginIndex + SESSION_BEGIN_MARKER.length, endIndex).trim();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      'token' in parsed &&
      'maxAge' in parsed &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0 &&
      typeof parsed.maxAge === 'number' &&
      Number.isInteger(parsed.maxAge) &&
      parsed.maxAge > 0
    ) {
      return { token: parsed.token, maxAge: parsed.maxAge };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function runSshBootstrap(options: {
  host: string;
  remotePort: number;
  allowInstall: boolean;
  signal: AbortSignal;
  onStage?: (stage: SshBootstrapStage, message: string) => void;
  sshBinary?: string;
}): Promise<SshBootstrapResult> {
  const { host, remotePort, allowInstall, signal, onStage } = options;
  signal.throwIfAborted();
  onStage?.('connecting', `Connecting to ${host} via SSH…`);

  const binary = options.sshBinary ?? resolveSshBinary();
  const args = buildSshBootstrapArgs(host);
  const script = buildRemoteBootstrapScript({ remotePort, allowInstall });

  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let lineBuffer = '';
    let settled = false;

    const timeout = setTimeout(() => {
      if (!settled) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
        finishError(
          new SshError(`Remote bootstrap on "${host}" timed out.`, 504, stderr.trim() || undefined),
        );
      }
    }, bootstrapTimeoutMs);

    const onAbort = () => {
      if (!settled) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
        finishError(new SshError(`SSH connection to "${host}" was cancelled.`, 502));
      }
    };

    signal.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', onAbort);
    };

    const finishError = (error: SshError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    };

    const finishSuccess = (result: SshBootstrapResult) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < maxOutputBytes) {
        stdout += chunk.slice(0, maxOutputBytes - stdout.length);
      }
      lineBuffer += chunk;
      let newlineIndex = lineBuffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = lineBuffer.slice(0, newlineIndex).trim();
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        if (line.startsWith(STAGE_PREFIX)) {
          const rest = line.slice(STAGE_PREFIX.length);
          const sep = rest.indexOf(':');
          if (sep > 0) {
            const parsedStage = sshBootstrapStageSchema.safeParse(rest.slice(0, sep));
            const message = rest.slice(sep + 1);
            if (parsedStage.success) {
              onStage?.(parsedStage.data, message);
            }
          }
        }
        newlineIndex = lineBuffer.indexOf('\n');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < maxOutputBytes) {
        stderr += chunk.slice(0, maxOutputBytes - stderr.length);
      }
    });

    child.once('error', (error: NodeJS.ErrnoException) => {
      finishError(classifySshStderr(host, stderr, error.code));
    });

    child.once('exit', (code) => {
      if (settled) {
        return;
      }
      if (code !== 0) {
        const trimmedErr = stderr.trim();
        const classified = classifySshStderr(host, stderr);
        if (classified.message !== `SSH connection to "${host}" failed.` || !trimmedErr) {
          finishError(classified);
          return;
        }
        finishError(new SshError(`Could not start Beluga on "${host}".`, 502, trimmedErr));
        return;
      }
      try {
        finishSuccess(parseBootstrapStdout(stdout));
      } catch (error) {
        finishError(
          error instanceof SshError
            ? error
            : new SshError(
                `Remote bootstrap failed on "${host}".`,
                502,
                stderr.trim() || undefined,
              ),
        );
      }
    });

    child.stdin.on('error', () => {
      // Child may exit early on SSH error before stdin finishes writing.
    });
    child.stdin.end(script, 'utf8');
  });
}
