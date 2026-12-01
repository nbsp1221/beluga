import { globSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { posix, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const workspaces = new Map(
  globSync(['apps/*/package.json', 'packages/*/package.json'], {
    cwd: import.meta.dirname + '/..',
  }).map((path) => {
    const directory = posix.dirname(path.replaceAll('\\', '/'));
    const manifest = JSON.parse(
      readFileSync(new URL('../' + directory + '/package.json', import.meta.url), 'utf8'),
    );

    return [directory, manifest];
  }),
);
const byName = new Map([...workspaces].map(([directory, manifest]) => [manifest.name, directory]));
const sharedPackages = new Set(['packages/protocol', 'packages/runtime', 'packages/ui']);
const browserPackages = new Set(['apps/desktop', 'apps/web', 'packages/client', 'packages/ui']);
const hostPackages = new Set(['apps/cli', 'packages/host-plugins', 'packages/host-server']);
const desktopHostSource = 'apps/desktop/host/';
const browserFeature = /^packages\/client\/src\/(?:features\/([^/]+)|(workbench))\//;
const contractFile = /\/contract(?:\.d)?(?:\.[cm]?[jt]sx?)?$/;
const hostSource = 'packages/host-plugins/src/';
const hostSharedLayers = new Set(['filesystem', 'process', 'pi', 'agent-capabilities']);
const hostContractFile = /(?:^|\/)(?:contract|services)(?:\.d)?(?:\.[cm]?[jt]sx?)?$/;
const hostPolicyHelper = /^workspace\/tool-access(?:\.d)?(?:\.[cm]?[jt]sx?)?$/;
const clientTransportPlugin =
  /^packages\/client\/src\/transport\/plugin(?:\/index)?(?:\.d)?(?:\.[cm]?[jt]sx?)?$/;
const toolOperations = /^(?:filesystem|process)\//;
const toolPolicy = /^workspace\/(?:file-mutations\/|tool-access\.)/;
const piSdk = /^(?:@earendil-works\/pi-[^/]+|typebox)(?:\/|$)/;
const flue = /^@flue\//;

function workspaceOf(path) {
  return path.split('/').slice(0, 2).join('/');
}

function resolveExportEntry(entry) {
  if (typeof entry === 'string') {
    return entry;
  }
  if (!entry || typeof entry !== 'object') {
    return undefined;
  }
  for (const condition of ['default', 'import', 'types']) {
    if (Object.hasOwn(entry, condition)) {
      const resolved = resolveExportEntry(entry[condition]);
      if (resolved) {
        return resolved;
      }
    }
  }
  for (const value of Object.values(entry)) {
    const resolved = resolveExportEntry(value);
    if (resolved) {
      return resolved;
    }
  }
}

function exportedTarget(manifest, subpath) {
  for (const [key, target] of Object.entries(manifest.exports ?? {})) {
    if (key === subpath) {
      return target;
    }

    const star = key.indexOf('*');
    if (star !== -1 && typeof target === 'string') {
      const prefix = key.slice(0, star);
      const suffix = key.slice(star + 1);
      if (
        subpath.startsWith(prefix) &&
        subpath.endsWith(suffix) &&
        subpath.length > prefix.length + suffix.length
      ) {
        return target.replace('*', subpath.slice(prefix.length, subpath.length - suffix.length));
      }
    }
  }
}

function featureOf(path) {
  const match = path.match(browserFeature);
  return match?.[1] ?? match?.[2];
}

function checkImport(source, specifier) {
  const from = workspaceOf(source);
  if (posix.isAbsolute(specifier) || win32.isAbsolute(specifier) || specifier.startsWith('file:')) {
    return 'Import through a workspace entry point or a package-local path.';
  }

  let target = specifier;
  let to;
  if (specifier.startsWith('.')) {
    target = posix.join(posix.dirname(source), specifier);
    to = workspaceOf(target);
    if (from !== to) {
      return 'Use the other package’s public entry point instead of a relative path.';
    }
  } else {
    const packageName = specifier
      .split('/')
      .slice(0, specifier.startsWith('@') ? 2 : 1)
      .join('/');
    to = byName.get(packageName);
    if (to) {
      const manifest = workspaces.get(from);
      if (
        from !== to &&
        ![
          manifest.dependencies,
          manifest.devDependencies,
          manifest.peerDependencies,
          manifest.optionalDependencies,
        ].some((dependencies) => Object.hasOwn(dependencies ?? {}, packageName))
      ) {
        return 'Declare the workspace dependency in the importing package.';
      }

      const entry = exportedTarget(workspaces.get(to), '.' + specifier.slice(packageName.length));
      if (!entry) {
        return 'Use an exported workspace entry point.';
      }
      const resolved = resolveExportEntry(entry);
      if (resolved) {
        let mapped = posix.join(to, resolved);
        if (from === to && mapped.startsWith(to + '/dist/')) {
          mapped = to + '/src/' + mapped.slice((to + '/dist/').length);
        }
        target = mapped;
      } else {
        target = specifier;
      }
    }
  }

  if (to?.startsWith('apps/') && from !== to) {
    return 'An app owns its implementation.';
  }
  const isSource = source.startsWith(from + '/src/');
  if (isSource && sharedPackages.has(from) && to && !sharedPackages.has(to)) {
    return 'Shared packages may only import shared packages.';
  }
  if (
    isSource &&
    from === 'packages/protocol' &&
    (isBuiltin(specifier) ||
      (to && to !== from) ||
      /^(?:react(?:-dom)?|@flue\/(?:runtime|sdk))(?:\/|$)/.test(specifier))
  ) {
    return 'The wire protocol must stay independent of platform and runtime implementations.';
  }
  if (
    browserPackages.has(from) &&
    !source.startsWith(desktopHostSource) &&
    (hostPackages.has(to) ||
      target.startsWith(desktopHostSource) ||
      (isSource &&
        (isBuiltin(specifier) ||
          specifier.startsWith('@flue/runtime') ||
          /^@hono\/node-server(?:\/|$)/.test(specifier))))
  ) {
    return 'Browser code cannot import Host or Node implementation.';
  }
  if (
    (hostPackages.has(from) || source.startsWith(desktopHostSource)) &&
    ((browserPackages.has(to) && !target.startsWith(desktopHostSource)) ||
      specifier === '@workspace/runtime/react')
  ) {
    return 'Host modules cannot import browser implementation.';
  }

  if (source.startsWith(hostSource) && !source.endsWith('.test.ts')) {
    const module = source.slice(hostSource.length);
    const dependency = target.startsWith(hostSource) ? target.slice(hostSource.length) : '';
    if (
      (toolOperations.test(module) || toolPolicy.test(module)) &&
      (piSdk.test(specifier) ||
        flue.test(specifier) ||
        /^(?:pi\/|agent-capabilities\/)/.test(dependency) ||
        (toolOperations.test(module) && dependency.startsWith('workspace/')))
    ) {
      return 'Tool contracts and Host policy must stay independent of Pi and agent registration.';
    }
    if (
      module.startsWith('pi/') &&
      (flue.test(specifier) || /^(?:agent-capabilities\/|workspace\/)/.test(dependency))
    ) {
      return 'Pi adapters must consume operation contracts and receive Host policy from their caller.';
    }
    if (module.startsWith('agent-capabilities/') && piSdk.test(specifier)) {
      return 'Agent registration must use the Pi adapter instead of importing the Pi SDK.';
    }
    if (dependency) {
      const sourceDomain = module.split('/')[0];
      const targetDomain = dependency.split('/')[0];
      if (
        sourceDomain !== targetDomain &&
        !hostSharedLayers.has(targetDomain) &&
        !hostContractFile.test(dependency) &&
        !hostPolicyHelper.test(dependency)
      ) {
        return 'Use the other Host plugin’s contract or services entry point.';
      }
    }
  }

  const sourceFeature = featureOf(source);
  const targetFeature = featureOf(target);
  if (
    sourceFeature &&
    (target.startsWith('packages/client/src/bootstrap/') || clientTransportPlugin.test(target))
  ) {
    return 'Browser features cannot import product assembly.';
  }
  if (
    sourceFeature &&
    targetFeature &&
    sourceFeature !== targetFeature &&
    !contractFile.test(target)
  ) {
    return 'Use the other browser feature’s contract.';
  }
}

export function findBoundaryViolations(source, contents) {
  const file = ts.createSourceFile(source, contents, ts.ScriptTarget.Latest);
  const imports = new Set();

  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      specifier = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      specifier = node.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      specifier = node.argument.literal;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier)) {
      imports.add(specifier.text);
    }
    ts.forEachChild(node, visit);
  }

  visit(file);
  return [...imports].flatMap((fileName) => {
    const message = checkImport(source, fileName);
    return message ? [`${source}: ${fileName}. ${message}`] : [];
  });
}

function stringLiteralValue(expression) {
  if (!expression) {
    return undefined;
  }
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)) {
    return stringLiteralValue(expression.expression);
  }
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
    return expression.text;
  }
}

function runtimeServiceKeys(source, contents) {
  const file = ts.createSourceFile(source, contents, ts.ScriptTarget.Latest);
  const localStringConstants = new Map();
  for (const statement of file.statements) {
    if (
      ts.isVariableStatement(statement) &&
      (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
    ) {
      for (const declaration of statement.declarationList.declarations) {
        const value = stringLiteralValue(declaration.initializer);
        if (ts.isIdentifier(declaration.name) && value !== undefined) {
          localStringConstants.set(declaration.name.text, value);
        }
      }
    }
  }

  const keys = [];
  const errors = [];

  function visit(node) {
    if (
      ts.isModuleDeclaration(node) &&
      ts.isStringLiteral(node.name) &&
      node.name.text === '@workspace/runtime' &&
      node.body &&
      ts.isModuleBlock(node.body)
    ) {
      for (const statement of node.body.statements) {
        if (ts.isInterfaceDeclaration(statement) && statement.name.text === 'Services') {
          for (const member of statement.members) {
            if (!ts.isPropertySignature(member) && !ts.isMethodSignature(member)) {
              continue;
            }
            if (
              ts.isIdentifier(member.name) ||
              ts.isStringLiteral(member.name) ||
              ts.isNoSubstitutionTemplateLiteral(member.name)
            ) {
              keys.push(member.name.text);
            } else if (ts.isComputedPropertyName(member.name)) {
              const expression = member.name.expression;
              const resolved =
                stringLiteralValue(expression) ??
                (ts.isIdentifier(expression)
                  ? localStringConstants.get(expression.text)
                  : undefined);
              if (resolved !== undefined) {
                keys.push(resolved);
              } else {
                errors.push(
                  `${source}: Use a string literal key in @workspace/runtime Services declarations.`,
                );
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(file);
  return { keys, errors };
}

export function findServiceCollisions(files) {
  const owners = new Map();
  const errors = [];
  for (const { source, contents } of files) {
    const from = workspaceOf(source);
    if (
      !(source.startsWith(from + '/src/') || source.startsWith(desktopHostSource)) ||
      /\.test\.[cm]?[jt]sx?$/.test(source)
    ) {
      continue;
    }
    const result = runtimeServiceKeys(source, contents);
    errors.push(...result.errors);
    for (const key of result.keys) {
      const sources = owners.get(key) ?? new Set();
      sources.add(source);
      owners.set(key, sources);
    }
  }
  return [
    ...errors,
    ...[...owners.entries()].flatMap(([key, sources]) =>
      sources.size > 1
        ? [
            `Duplicate @workspace/runtime Services key "${key}" declared in ${[...sources].join(', ')}. Use distinct service keys across Host and Client.`,
          ]
        : [],
    ),
  ];
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const sourcePatterns = [
    'host/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
    'src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
    'test/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
    '*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
  ];
  const root = import.meta.dirname + '/..';
  const files = [...workspaces.keys()].flatMap((workspace) =>
    globSync(sourcePatterns, {
      cwd: root + '/' + workspace,
      exclude: ['**/node_modules/**'],
    }).map((path) => {
      const source = workspace + '/' + path.replaceAll('\\', '/');
      return { source, contents: readFileSync(root + '/' + source, 'utf8') };
    }),
  );
  const violations = [
    ...files.flatMap(({ source, contents }) => findBoundaryViolations(source, contents)),
    ...findServiceCollisions(files),
  ];
  if (violations.length) {
    console.error(violations.join('\n'));
    process.exitCode = 1;
  }
}
