import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { parseEnv } from './config.ts';
import { listenPort } from './node-listen.ts';
import { analyzeScript, type ScriptRun, type ScriptScope, type ServerCommand } from './node-script.ts';
import { expandShellVars, readText, toPort, type Stack, type StackContext } from './stack.ts';
import { isRecord } from './types.ts';

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

interface Framework {
  bin: RegExp;
  sub?: RegExp;
  port: number;
  ignoresPortEnv?: boolean;
  config?: { file: string; block: string };
}

interface FoundPort {
  port: number | null;
  env: Record<string, string>;
}

const SCRIPT_NAMES = ['dev', 'start:dev', 'start'] as const;
const LOCKFILES: readonly [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];
const RUN: Record<PackageManager, string> = { npm: 'npm run', pnpm: 'pnpm', yarn: 'yarn', bun: 'bun run' };

const VITE = { ignoresPortEnv: true, config: { file: 'vite.config', block: 'server' } };
const FRAMEWORKS: readonly Framework[] = [
  { bin: /^next$/, port: 3000 },
  { bin: /^(react-scripts|craco|react-app-rewired|docusaurus)$/, port: 3000 },
  { bin: /^(nuxt|nuxi)$/, port: 3000, config: { file: 'nuxt.config', block: 'devServer' } },
  { bin: /^vite$/, sub: /^preview$/, port: 4173, ...VITE, config: { file: 'vite.config', block: 'preview' } },
  { bin: /^vite$/, port: 5173, ...VITE },
  { bin: /^react-router$/, sub: /^dev$/, port: 5173, ...VITE },
  { bin: /^remix$/, sub: /^vite:dev$/, port: 5173, ...VITE },
  { bin: /^astro$/, port: 4321, ignoresPortEnv: true, config: { file: 'astro.config', block: 'server' } },
  { bin: /^ng$/, port: 4200, ignoresPortEnv: true },
  { bin: /^vue-cli-service$/, port: 8080, config: { file: 'vue.config', block: 'devServer' } },
  { bin: /^(webpack|webpack-dev-server)$/, port: 8080, ignoresPortEnv: true, config: { file: 'webpack.config', block: 'devServer' } },
  { bin: /^gatsby$/, sub: /^develop$/, port: 8000 },
];

export const nodeStack: Stack = {
  id: 'node',
  label: 'Node services',
  detect(dir, files, ctx) {
    const pkg = files.has('package.json') ? readPackage(dir) : null;
    const scope = pkg && scriptScope(dir, files, pkg);
    const picked = scope && pickScript(scope);
    if (!picked) return null;
    return {
      dir,
      runDir: dir,
      cmd: `${RUN[packageManager(dir, ctx.root)]} ${picked.name}`,
      ...findPort(picked.run.servers, dir, ctx),
      health: null,
      build: null,
      jar: null,
      facts: null,
      warnings: picked.run.startsOthers
        ? [`its "${picked.name}" script also starts other packages, which would then run twice. Use a script that starts only this service.`]
        : [],
    };
  },
};

function readPackage(dir: string): Record<string, unknown> | null {
  try {
    const pkg: unknown = JSON.parse((readText(path.join(dir, 'package.json')) ?? '').replace(/^\uFEFF/, ''));
    return isRecord(pkg) ? pkg : null;
  } catch {
    return null;
  }
}

function scriptScope(dir: string, files: ReadonlySet<string>, pkg: Record<string, unknown>): ScriptScope {
  const scripts = new Map<string, string>();
  for (const [name, script] of Object.entries(isRecord(pkg.scripts) ? pkg.scripts : {})) {
    if (typeof script === 'string' && script.trim()) scripts.set(name, script);
  }
  const workspaceRoot =
    pkg.workspaces != null || files.has('lerna.json') || (files.has('pnpm-workspace.yaml') && hasPnpmPackages(dir));
  return { dir, scripts, workspaceRoot };
}

function hasPnpmPackages(dir: string): boolean {
  try {
    const doc: unknown = YAML.parse(readText(path.join(dir, 'pnpm-workspace.yaml')) ?? '');
    return isRecord(doc) && Array.isArray(doc.packages) && doc.packages.length > 0;
  } catch {
    return false;
  }
}

function pickScript(scope: ScriptScope): { name: string; run: ScriptRun } | null {
  const runs = SCRIPT_NAMES.map((name) => ({ name, run: analyzeScript(name, scope) }));
  const first = runs.find(({ run }) => run.servers.length || run.startsOthers);
  if (!first?.run.servers.length) return null;
  return runs.find(({ run }) => run.servers.length && !run.startsOthers) ?? first;
}

function packageManager(serviceDir: string, root: string): PackageManager {
  for (let dir = serviceDir; ; dir = path.dirname(dir)) {
    const declared = readPackage(dir)?.packageManager;
    const name = typeof declared === 'string' ? declared.split('@')[0] : null;
    if (name && Object.hasOwn(RUN, name)) return name as PackageManager;
    const lockfile = LOCKFILES.find(([file]) => fs.existsSync(path.join(dir, file)));
    if (lockfile) return lockfile[1];
    if (dir === root || dir === path.dirname(dir)) return 'npm';
  }
}

function findPort(servers: readonly ServerCommand[], dir: string, ctx: StackContext): FoundPort {
  const ownEnv = parseEnv(readText(path.join(dir, '.env')) ?? '');
  const compose = ctx.composeFor(dir);
  for (const server of servers) {
    const found = serverPort(server, dir, ownEnv, compose?.envPort ?? null, ctx.envVars);
    if (found) return found;
  }
  const port = compose?.containerPort ?? null;
  return { port, env: port ? keepPort(port, ctx.envVars) : {} };
}

function serverPort(
  server: ServerCommand,
  dir: string,
  ownEnv: Record<string, string>,
  composePort: number | null,
  envVars: Record<string, string>,
): FoundPort | null {
  const words = server.args.join(' ').split(/\s+/);
  const shellEnv = { ...envVars, ...server.env };
  const flag = flagValue(words, ['--port', '-p']);
  if (flag !== null) {
    const port = toPort(expandShellVars(flag, shellEnv));
    if (port) return { port, env: {} };
    const name = /^\$\{?(\w+)/.exec(flag)?.[1];
    const value = name ? ownEnv[name] : undefined;
    return name && value && toPort(value) ? { port: toPort(value), env: { [name]: value } } : null;
  }
  const sub = words.find((w) => w && !w.startsWith('-')) ?? '';
  const framework = FRAMEWORKS.find((f) => f.bin.test(server.bin) && (!f.sub || f.sub.test(sub)));
  const configured = framework && configuredPort(framework, dir, flagValue(words, ['--config', '-c']));
  if (!framework?.ignoresPortEnv || configured === null) {
    const scriptPort = toPort(expandShellVars(server.env.PORT ?? '', envVars));
    if (scriptPort) return { port: scriptPort, env: {} };
    const port = toPort(ownEnv.PORT) ?? composePort;
    if (port) return { port, env: toPort(envVars.PORT) === port ? {} : { PORT: String(port) } };
  }
  if (!framework) return listenFound(server, dir, ownEnv, envVars);
  if (configured === null) return null;
  const port = configured ?? framework.port;
  return { port, env: framework.ignoresPortEnv ? {} : keepPort(port, envVars) };
}

function listenFound(
  server: ServerCommand,
  dir: string,
  ownEnv: Record<string, string>,
  envVars: Record<string, string>,
): FoundPort | null {
  const found = listenPort(server, dir, { ...ownEnv, ...envVars });
  if (!found) return null;
  return { port: found.port, env: found.envName === 'PORT' ? keepPort(found.port, envVars) : {} };
}

function keepPort(port: number, envVars: Record<string, string>): Record<string, string> {
  return envVars.PORT == null || toPort(envVars.PORT) === port ? {} : { PORT: String(port) };
}

function flagValue(words: readonly string[], names: readonly string[]): string | null {
  for (const [i, word] of words.entries()) {
    if (names.includes('-p') && /^-p\d+$/.test(word)) return word.slice(2);
    for (const name of names) {
      const value = word === name ? words[i + 1] : word.startsWith(`${name}=`) ? word.slice(name.length + 1) : undefined;
      if (value !== undefined && (name !== '-p' || /^["']?[\d$]/.test(value))) return value.replace(/["']/g, '');
    }
  }
  return null;
}

function configuredPort(framework: Framework, dir: string, configFile: string | null): number | null | undefined {
  if (framework.bin.test('ng')) return angularPort(dir);
  if (!framework.config) return undefined;
  const { file, block } = framework.config;
  const candidates = configFile ? [configFile] : ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => `${file}.${ext}`);
  const found = candidates.map((f) => path.resolve(dir, f)).find((f) => fs.existsSync(f));
  const text = found && readText(found);
  return text ? blockPort(text.replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1'), block) : undefined;
}

function blockPort(text: string, block: string): number | null | undefined {
  const start = new RegExp(`\\b${block}\\s*:\\s*\\{`).exec(text);
  if (!start) return new RegExp(`\\b${block}\\b`).test(text) && /\bport\b/.test(text) ? null : undefined;
  let depth = 1;
  let body = '';
  for (let i = start.index + start[0].length; i < text.length && depth > 0; i += 1) {
    if ('{[('.includes(text[i]!)) depth += 1;
    if (depth === 1) body += text[i];
    if ('}])'.includes(text[i]!)) depth -= 1;
  }
  if (!/\bport\b/.test(body)) return undefined;
  return toPort(/\bport\s*:\s*(\d+)\s*(?:[,}]|$)/.exec(body)?.[1]);
}

function angularPort(dir: string): number | null | undefined {
  const ports = new Set([...(readText(path.join(dir, 'angular.json')) ?? '').matchAll(/"port"\s*:\s*(\d+)/g)].map((m) => Number(m[1])));
  if (!ports.size) return undefined;
  return ports.size === 1 ? [...ports][0]! : null;
}
