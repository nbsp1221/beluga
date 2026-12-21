import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { extname, join } from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { build as viteBuild } from 'vite';

const desktop = fileURLToPath(new URL('../src-tauri/', import.meta.url));
const root = fileURLToPath(new URL('../../../', import.meta.url));
const runtime = join(desktop, 'dist', 'runtime');
const host = join(runtime, 'host');
const web = join(runtime, 'web');
const binaries = join(desktop, 'dist', 'binaries');
const node = join(binaries, 'beluga-node-x86_64-pc-windows-msvc.exe');
const nodeVersion = '24.22.2';
const distribution = `https://nodejs.org/dist/v${nodeVersion}`;
const checksum = '1c331340fa6cac5e4294725959070a143fa0507195a78ad77eed7943f719aac9';

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('The first Beluga desktop installer targets Windows x64.');
}
const pnpm = process.env.npm_execpath;
if (!pnpm) {
  throw new Error('Run Windows packaging with pnpm.');
}

function run(cwd, ...args) {
  const native = extname(pnpm).toLowerCase() === '.exe';
  const command = native ? pnpm : process.execPath;
  const commandArgs = native ? args : [pnpm, ...args];
  const result = spawnSync(command, commandArgs, { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    throw result.error ?? new Error(`pnpm ${args[0]} failed (${result.status}).`);
  }
}

async function download(url) {
  const response = await globalThis.fetch(url);
  if (!response.ok) {
    throw new Error(`Node distribution download failed (${response.status}).`);
  }
  return Buffer.from(await response.arrayBuffer());
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

await mkdir(binaries, { recursive: true });
const current = await readFile(node).catch(() => undefined);
if (!current || sha256(current) !== checksum) {
  const binary = await download(`${distribution}/win-x64/node.exe`);
  if (sha256(binary) !== checksum) {
    throw new Error('Bundled Node checksum does not match.');
  }
  await writeFile(node, binary);
}
await mkdir(runtime, { recursive: true });
// Both Windows bundles use this directory as their entire application payload.
if ((await realpath(runtime)).toLowerCase() !== runtime.toLowerCase()) {
  throw new Error('The desktop runtime directory must be local to the desktop package.');
}
for (const entry of await readdir(runtime, { withFileTypes: true })) {
  if (entry.isSymbolicLink()) {
    throw new Error('The desktop runtime must not contain junctions.');
  }
}
await rm(runtime, { recursive: true });
await mkdir(runtime);
await cp(join(root, 'LICENSE'), join(runtime, 'LICENSE'));
await cp(join(desktop, 'icons', 'icon.png'), join(runtime, 'icon.png'));
await cp(join(root, 'THIRD_PARTY_NOTICES.md'), join(runtime, 'THIRD_PARTY_NOTICES.md'));
await cp(
  join(root, 'packages/client/node_modules/@flue/sdk/LICENSE'),
  join(runtime, 'FLUE-SDK-LICENSE.txt'),
);
await writeFile(
  join(runtime, 'NODE-LICENSE.txt'),
  await download(`https://raw.githubusercontent.com/nodejs/node/v${nodeVersion}/LICENSE`),
);

run(root, 'exec', 'turbo', 'run', 'build', '--filter=web', '--filter=@workspace/desktop');

run(
  root,
  '--filter',
  '@workspace/desktop',
  '--config.node-linker=hoisted',
  '--config.inject-workspace-packages=true',
  'deploy',
  '--prod',
  host,
);
await cp(join(root, 'apps/web/dist'), web, { recursive: true });
await readFile(join(host, 'dist/host/main.js'));

// Bundle the Desktop Host entries with standard Rolldown code splitting (minify: false for
// clean stack traces and to avoid AV heuristic false positives) so startup parses only the
// minimal entry chunk while lazy provider SDKs and extract-html remain in separate chunks.
const nodeBuiltins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
const externalizeExtractHtml = {
  name: 'externalize-extract-html',
  resolveId(source, importer) {
    if (
      importer &&
      (source === './extract-html.js' ||
        source.endsWith('/extract-html.js') ||
        source.endsWith('\\extract-html.js'))
    ) {
      return { id: './extract-html.js', external: true };
    }
    return null;
  },
};
const bundledHostDir = join(host, 'dist', 'host-bundled');

await viteBuild({
  configFile: false,
  root: host,
  logLevel: 'warn',
  ssr: {
    noExternal: true,
    target: 'node',
  },
  plugins: [externalizeExtractHtml],
  build: {
    ssr: true,
    outDir: bundledHostDir,
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    target: 'node24',
    rolldownOptions: {
      input: {
        'main': join(host, 'dist/host/main.js'),
        'extract-worker': join(
          host,
          'node_modules/@workspace/host-plugins/dist/web/providers/http/extract-worker.js',
        ),
        'extract-html': join(
          host,
          'node_modules/@workspace/host-plugins/dist/web/providers/http/extract-html.js',
        ),
      },
      external: (id) =>
        nodeBuiltins.has(id) ||
        id === '@earendil-works/pi-coding-agent' ||
        id.startsWith('@earendil-works/pi-coding-agent/'),
      output: {
        format: 'es',
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
      },
    },
  },
});

await rm(join(host, 'dist/host'), { recursive: true, force: true });
await cp(bundledHostDir, join(host, 'dist/host'), { recursive: true });
await rm(bundledHostDir, { recursive: true, force: true });

// Bundle @earendil-works/pi-coding-agent into a single lazy-loaded ESM file so the first
// workspace tool call opens one file instead of hundreds of loose node_modules files under
// Windows Defender, while preserving its package.json location for config discovery.
const piPackageDir = join(host, 'node_modules', '@earendil-works', 'pi-coding-agent');
const bundledPiDir = join(host, 'dist', 'pi-bundled');
const piExternal = new Set(['@silvia-odwyer/photon-node', 'quickjs-wasi']);

await viteBuild({
  configFile: false,
  root: host,
  logLevel: 'warn',
  ssr: {
    noExternal: true,
    target: 'node',
  },
  build: {
    ssr: join(piPackageDir, 'dist', 'index.js'),
    outDir: bundledPiDir,
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    target: 'node24',
    rolldownOptions: {
      external: (id) =>
        nodeBuiltins.has(id) ||
        piExternal.has(id) ||
        Array.from(piExternal).some((pkg) => id.startsWith(`${pkg}/`)),
      output: {
        format: 'es',
        entryFileNames: 'index.js',
        codeSplitting: false,
      },
    },
  },
});

await rm(join(piPackageDir, 'dist'), { recursive: true, force: true });
await cp(bundledPiDir, join(piPackageDir, 'dist'), { recursive: true });
await rm(bundledPiDir, { recursive: true, force: true });

// Remove already-bundled code files from deployed node_modules while preserving the
// bundled @earendil-works/pi-coding-agent entry, its external WASM packages, and every
// third-party license/notice file.
const keepPaths = new Set([
  join(piPackageDir, 'package.json').toLowerCase(),
  join(piPackageDir, 'dist', 'index.js').toLowerCase(),
]);
const keepDirs = new Set(
  Array.from(piExternal, (pkg) => join(host, 'node_modules', ...pkg.split('/')).toLowerCase()),
);
const noticeDirPattern = /^(?:third[_-]?party[_-]?notices?|licen[cs]es?|notices?)$/i;
const licenseFilePattern =
  /^(?:licen[cs]es?|notices?|copying|copyright|third[_-]?party|patents)(?:[._-].*)?$/i;

async function collectNoticeFiles(dir, insideNoticeDir = false, results = new Set()) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error('Desktop Host deployment must not contain links.');
    }
    if (entry.isDirectory()) {
      await collectNoticeFiles(full, insideNoticeDir || noticeDirPattern.test(entry.name), results);
      continue;
    }
    if (insideNoticeDir || licenseFilePattern.test(entry.name)) {
      results.add(full.toLowerCase());
    }
  }
  return results;
}

async function pruneBundledNodeModules(dir, insideNoticeDir = false) {
  if (keepDirs.has(dir.toLowerCase())) {
    return true;
  }
  let keptAny = false;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error('Desktop Host deployment must not contain links.');
    }
    if (entry.isDirectory()) {
      const childKept = await pruneBundledNodeModules(
        full,
        insideNoticeDir || noticeDirPattern.test(entry.name),
      );
      if (!childKept) {
        await rm(full, { recursive: true, force: true });
      } else {
        keptAny = true;
      }
      continue;
    }
    if (
      insideNoticeDir ||
      keepPaths.has(full.toLowerCase()) ||
      licenseFilePattern.test(entry.name)
    ) {
      keptAny = true;
      continue;
    }
    await rm(full, { force: true });
  }
  return keptAny;
}

const nodeModulesDir = join(host, 'node_modules');
const noticesBefore = await collectNoticeFiles(nodeModulesDir);
await pruneBundledNodeModules(nodeModulesDir);
const noticesAfter = await collectNoticeFiles(nodeModulesDir);
for (const notice of noticesBefore) {
  if (!noticesAfter.has(notice)) {
    throw new Error(`Third-party notice file was pruned unexpectedly: ${notice}`);
  }
}

for (const entry of await readdir(host, { recursive: true, withFileTypes: true })) {
  if (entry.isSymbolicLink()) {
    throw new Error('Desktop Host deployment must not contain links.');
  }
}
