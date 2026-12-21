import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  buildRemoteBootstrapScript,
  buildSshBootstrapArgs,
  parseBootstrapStdout,
} from '../apps/desktop/host/ssh-bootstrap.js';
import { discoverSshHosts, validateSshTarget } from '../apps/desktop/host/ssh-config.js';
import { buildSshTunnelArgs, classifySshStderr } from '../apps/desktop/host/ssh-tunnel.js';

test('validateSshTarget accepts safe targets and rejects options or shell metacharacters', () => {
  expect(validateSshTarget('devbox-main')).toBe('devbox-main');
  expect(validateSshTarget('alice@203.0.113.20')).toBe('alice@203.0.113.20');
  expect(validateSshTarget('  dev_box.internal  ')).toBe('dev_box.internal');

  expect(validateSshTarget('')).toBeUndefined();
  expect(validateSshTarget('-oProxyCommand=calc')).toBeUndefined();
  expect(validateSshTarget('host;rm -rf /')).toBeUndefined();
  expect(validateSshTarget('host $(whoami)')).toBeUndefined();
  expect(validateSshTarget('host\nwhoami')).toBeUndefined();
  expect(validateSshTarget('host with space')).toBeUndefined();
});

test('discoverSshHosts parses Include files, glob patterns, and Host * defaults while blocking cycles', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-ssh-config-'));
  try {
    const sshDir = join(root, '.ssh');
    const confDir = join(sshDir, 'config.d');
    await mkdir(confDir, { recursive: true });
    await writeFile(
      join(confDir, 'work.conf'),
      `
# Recursive cycle back to main config must not loop forever.
Include ~/.ssh/config

Host gpu-box
  HostName 198.51.100.42
  Port 2222
`,
      'utf8',
    );
    await writeFile(
      join(sshDir, 'config'),
      `
Include config.d/*.conf

Host devbox-main prod-alias
  HostName 203.0.113.50
  User alice # inline comment

Host *.ignored !negated
  User nobody

Host *
  User fallback-user
  Port 2200
`,
      'utf8',
    );

    const { hosts } = await discoverSshHosts({ homeDir: root });
    expect(hosts).toEqual([
      { alias: 'gpu-box', hostname: '198.51.100.42', user: 'fallback-user', port: 2222 },
      { alias: 'devbox-main', hostname: '203.0.113.50', user: 'alice', port: 2200 },
      { alias: 'prod-alias', hostname: '203.0.113.50', user: 'alice', port: 2200 },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('discoverSshHosts honors OpenSSH first-value-wins precedence and negated Host patterns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-ssh-precedence-'));
  try {
    const sshDir = join(root, '.ssh');
    await mkdir(sshDir, { recursive: true });
    await writeFile(
      join(sshDir, 'config'),
      `
Host *
  User global-first

Host devbox-main
  HostName 203.0.113.10
  User later-user
  Port 2222

Host *.prod !bastion.prod
  Port 2201

Host app.prod bastion.prod
  HostName 198.51.100.10
`,
      'utf8',
    );

    const { hosts } = await discoverSshHosts({ homeDir: root });
    expect(hosts).toEqual([
      { alias: 'devbox-main', hostname: '203.0.113.10', user: 'global-first', port: 2222 },
      { alias: 'app.prod', hostname: '198.51.100.10', user: 'global-first', port: 2201 },
      { alias: 'bastion.prod', hostname: '198.51.100.10', user: 'global-first' },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('discoverSshHosts scopes conditional Include files to the enclosing Host and scales on large configs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-ssh-conditional-'));
  try {
    const sshDir = join(root, '.ssh');
    await mkdir(sshDir, { recursive: true });
    await writeFile(
      join(sshDir, 'admin.conf'),
      `
HostName 203.0.113.99
User ops
Port 2200
`,
      'utf8',
    );
    await writeFile(
      join(sshDir, 'config'),
      `
Host admin
  Include admin.conf

Host dev
  HostName 198.51.100.20
  User devuser
  Port 2022
`,
      'utf8',
    );

    const scoped = await discoverSshHosts({ homeDir: root });
    expect(scoped.hosts).toEqual([
      { alias: 'admin', hostname: '203.0.113.99', user: 'ops', port: 2200 },
      { alias: 'dev', hostname: '198.51.100.20', user: 'devuser', port: 2022 },
    ]);

    const largeLines = Array.from(
      { length: 2000 },
      (_, index) => `Host box-${index}\n  HostName 198.51.100.${(index % 250) + 1}\n  User alice\n`,
    );
    largeLines.push('Host *\n  Port 2222\n');
    const largeConfigPath = join(sshDir, 'large-config');
    await writeFile(largeConfigPath, largeLines.join('\n'), 'utf8');

    const start = performance.now();
    const large = await discoverSshHosts({ homeDir: root, configPath: largeConfigPath });
    const elapsedMs = performance.now() - start;
    expect(large.hosts).toHaveLength(2000);
    expect(large.hosts[0]).toEqual({
      alias: 'box-0',
      hostname: '198.51.100.1',
      user: 'alice',
      port: 2222,
    });
    expect(elapsedMs).toBeLessThan(250);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('discoverSshHosts supports repeated Includes, Match all resets, and grouped nested Includes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-ssh-repeated-'));
  try {
    const sshDir = join(root, '.ssh');
    await mkdir(sshDir, { recursive: true });
    await writeFile(join(sshDir, 'shared.conf'), 'User ops\nPort 2200\n', 'utf8');
    await writeFile(
      join(sshDir, 'inventory.conf'),
      'Host dev\n  HostName 198.51.100.30\n  User devuser\n  Port 2022\n',
      'utf8',
    );
    await writeFile(
      join(sshDir, 'config'),
      `
Host admin
  HostName 203.0.113.10
  Include shared.conf

Host staging
  HostName 203.0.113.11
  Include shared.conf

Match all
Include inventory.conf

Host *
  User fallback
  Port 2222
`,
      'utf8',
    );

    const { hosts } = await discoverSshHosts({ homeDir: root });
    expect(hosts).toEqual([
      { alias: 'admin', hostname: '203.0.113.10', user: 'ops', port: 2200 },
      { alias: 'staging', hostname: '203.0.113.11', user: 'ops', port: 2200 },
      { alias: 'dev', hostname: '198.51.100.30', user: 'devuser', port: 2022 },
    ]);

    // Grouped literal Host including 1,000 per-host blocks stays fast and indexes only the smallest literal set.
    const names = Array.from({ length: 1000 }, (_, index) => `node-${index}`);
    await writeFile(
      join(sshDir, 'nodes.conf'),
      names
        .map((name, index) => `Host ${name}\n  HostName 198.51.100.${(index % 250) + 1}\n`)
        .join('\n'),
      'utf8',
    );
    const groupedConfig = join(sshDir, 'grouped-config');
    await writeFile(groupedConfig, `Host ${names.join(' ')}\n  Include nodes.conf\n`, 'utf8');

    const start = performance.now();
    const grouped = await discoverSshHosts({ homeDir: root, configPath: groupedConfig });
    const elapsedMs = performance.now() - start;
    expect(grouped.hosts).toHaveLength(1000);
    expect(grouped.hosts[999]).toEqual({ alias: 'node-999', hostname: '198.51.100.250' });
    expect(elapsedMs).toBeLessThan(250);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('SSH argument builders enforce loopback forwarding, BatchMode, -- terminator, and host-key verification', () => {
  const tunnelArgs = buildSshTunnelArgs('devbox-main', 41234, 8917);
  expect(tunnelArgs).toContain('-N');
  expect(tunnelArgs).toContain('-T');
  expect(tunnelArgs).toContain('BatchMode=yes');
  expect(tunnelArgs).toContain('ExitOnForwardFailure=yes');
  expect(tunnelArgs).toContain('127.0.0.1:41234:127.0.0.1:8917');
  expect(tunnelArgs.slice(-2)).toEqual(['--', 'devbox-main']);
  expect(tunnelArgs.join(' ')).not.toContain('StrictHostKeyChecking=no');

  const bootstrapArgs = buildSshBootstrapArgs('devbox-main');
  expect(bootstrapArgs).toContain('-T');
  expect(bootstrapArgs).toContain('BatchMode=yes');
  expect(bootstrapArgs.slice(-4)).toEqual(['--', 'devbox-main', 'sh', '-s']);
  expect(bootstrapArgs.join(' ')).not.toContain('StrictHostKeyChecking=no');

  const script = buildRemoteBootstrapScript({ remotePort: 8917, installScope: 'none' });
  expect(script).toContain('umask 077');
  expect(script).toContain('mkdir -m 700 -p "$BELUGA_DATA_DIR"');
  expect(script).toContain('BELUGA_PORT=8917');
  expect(script).toContain('BELUGA_ALLOW_INSTALL=none');
  expect(script).toContain('"$BELUGA_BIN" auth ssh-session');
  expect(script).toContain('systemctl --user start beluga.service');
  expect(script).toContain('"target\\":\\"cli\\"');
  expect(script).toContain('"target\\":\\"service\\"');
  expect(script).toContain('__BELUGA_SESSION_BEGIN__');
  expect(script).not.toContain('"$RAW_SESSION" 2>/dev/null');
  // CLI install requires "cli" scope; service-only scope still requests CLI consent if CLI is missing.
  expect(script).toContain('if [ "$BELUGA_ALLOW_INSTALL" != "cli" ]; then');
  expect(script).toContain('if [ "$BELUGA_ALLOW_INSTALL" = "none" ]; then');
  const serviceScript = buildRemoteBootstrapScript({ remotePort: 8917, installScope: 'service' });
  expect(serviceScript).toContain('BELUGA_ALLOW_INSTALL=service');
  const serviceConsentIndex = script.indexOf('"target\\":\\"service\\"');
  const serviceInstallIndex = script.indexOf('"$BELUGA_BIN" service install');
  expect(serviceConsentIndex).toBeGreaterThan(-1);
  expect(serviceInstallIndex).toBeGreaterThan(serviceConsentIndex);
});

test('parseBootstrapStdout ignores MOTD noise and parses ready, consent_required, and node_missing payloads', () => {
  const ready = parseBootstrapStdout(`
Welcome to Ubuntu 24.04 LTS!
__BELUGA_STAGE__:probing:Checking...
__BELUGA_SESSION_BEGIN__
{"token":"00112233-4455-6677-8899-aabbccddeeff","maxAge":86400}
__BELUGA_SESSION_END__
__BELUGA_BOOTSTRAP_BEGIN__
{"outcome":"ready","remoteOrigin":"http://127.0.0.1:8917","remoteVersion":"0.1.0-preview.1","lingerEnabled":true}
__BELUGA_BOOTSTRAP_END__
`);
  expect(ready).toEqual({
    outcome: 'ready',
    remoteBind: '127.0.0.1',
    remoteOrigin: 'http://127.0.0.1:8917',
    remoteVersion: '0.1.0-preview.1',
    sessionToken: '00112233-4455-6677-8899-aabbccddeeff',
    sessionMaxAge: 86400,
    lingerEnabled: true,
  });

  const consent = parseBootstrapStdout(`
__BELUGA_BOOTSTRAP_BEGIN__
{"outcome":"consent_required","nodeVersion":"24.2.0","installDir":"/home/alice/.local/share/beluga/cli","packageSpec":"@retn0/beluga@preview"}
__BELUGA_BOOTSTRAP_END__
`);
  expect(consent).toEqual({
    outcome: 'consent_required',
    target: 'cli',
    nodeVersion: '24.2.0',
    installDir: '/home/alice/.local/share/beluga/cli',
    packageSpec: '@retn0/beluga@preview',
  });

  const serviceConsent = parseBootstrapStdout(`
__BELUGA_BOOTSTRAP_BEGIN__
{"outcome":"consent_required","target":"service","nodeVersion":"24.2.0","installDir":"/home/alice/.local/share/beluga/cli","packageSpec":"@retn0/beluga@preview"}
__BELUGA_BOOTSTRAP_END__
`);
  expect(serviceConsent).toEqual({
    outcome: 'consent_required',
    target: 'service',
    nodeVersion: '24.2.0',
    installDir: '/home/alice/.local/share/beluga/cli',
    packageSpec: '@retn0/beluga@preview',
  });

  const missing = parseBootstrapStdout(`
__BELUGA_BOOTSTRAP_BEGIN__
{"outcome":"node_missing","nodeVersion":"20.18.0","platform":"Linux","arch":"x86_64"}
__BELUGA_BOOTSTRAP_END__
`);
  expect(missing).toEqual({
    outcome: 'node_missing',
    nodeVersion: '20.18.0',
    platform: 'Linux',
    arch: 'x86_64',
  });

  expect(() => parseBootstrapStdout('random output without markers')).toThrow(
    /did not return a valid status payload/i,
  );
  expect(() =>
    parseBootstrapStdout(`
__BELUGA_BOOTSTRAP_BEGIN__
{"outcome":"ready","remoteOrigin":"http://127.0.0.1:8917"}
__BELUGA_BOOTSTRAP_END__
`),
  ).toThrow(/incomplete response/i);
});

test('classifySshStderr maps common OpenSSH failure classes to actionable messages', () => {
  expect(classifySshStderr('devbox', '', 'ENOENT').message).toMatch(/OpenSSH client/i);
  const timeout = classifySshStderr('devbox', 'Connection timed out during banner exchange');
  expect(timeout.status).toBe(504);
  expect(timeout.message).toMatch(/timed out/i);
  expect(classifySshStderr('devbox', 'Host key verification failed.').message).toContain(
    'Run "ssh devbox" once in a terminal',
  );
  expect(classifySshStderr('devbox', 'Permission denied (publickey).').message).toMatch(
    /SSH authentication failed/i,
  );
  expect(classifySshStderr('devbox', 'ssh: Could not resolve hostname devbox').message).toMatch(
    /Could not reach "devbox"/i,
  );
});

test('discoverSshHosts tolerates single-quoted Match exec criteria and treats ? as an exact single-char wildcard', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-ssh-match-glob-'));
  try {
    const sshDir = join(root, '.ssh');
    await mkdir(sshDir, { recursive: true });
    await writeFile(
      join(sshDir, 'lab.conf'),
      'Host unexpected\n  HostName 198.51.100.99\n',
      'utf8',
    );
    await writeFile(join(sshDir, 'lab1.conf'), 'Host lab-one\n  HostName 198.51.100.11\n', 'utf8');
    await writeFile(
      join(sshDir, 'config'),
      `
Include lab?.conf

Host build
  HostName build.example.com

Match host other exec 'which nc'
  User ignored-match-user

Host prod?
  User prod-special

Host prod prod1
  HostName prod.example.com

Host staging
  HostName staging.example.com
`,
      'utf8',
    );

    const { hosts } = await discoverSshHosts({ homeDir: root });
    expect(hosts).toEqual([
      { alias: 'lab-one', hostname: '198.51.100.11' },
      { alias: 'build', hostname: 'build.example.com' },
      { alias: 'prod', hostname: 'prod.example.com' },
      { alias: 'prod1', hostname: 'prod.example.com', user: 'prod-special' },
      { alias: 'staging', hostname: 'staging.example.com' },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('discoverSshHosts supports Include paths containing hashes and adjacent quoted segments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beluga-ssh-include-tokens-'));
  try {
    const sshDir = join(root, '.ssh');
    await mkdir(sshDir, { recursive: true });
    await writeFile(
      join(sshDir, 'work#1.conf'),
      'Host office\n  HostName office.example.com\n',
      'utf8',
    );
    await writeFile(join(sshDir, 'my work.conf'), 'Host lab\n  HostName lab.example.com\n', 'utf8');
    await writeFile(
      join(sshDir, 'stable.conf'),
      'Host stable\n  HostName stable.example.com\n',
      'utf8',
    );
    await writeFile(
      join(sshDir, 'config'),
      `
Include work#1.conf # trailing comment after whitespace
Include "my work".conf
Include "missing\\"quote.conf" stable.conf
`,
      'utf8',
    );

    const { hosts } = await discoverSshHosts({ homeDir: root });
    expect(hosts).toEqual([
      { alias: 'office', hostname: 'office.example.com' },
      { alias: 'lab', hostname: 'lab.example.com' },
      { alias: 'stable', hostname: 'stable.example.com' },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
