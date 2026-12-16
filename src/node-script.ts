import fs from 'node:fs';
import path from 'node:path';

export interface ScriptScope {
  dir: string;
  scripts: ReadonlyMap<string, string>;
  workspaceRoot: boolean;
}

export interface ServerCommand {
  bin: string;
  args: string[];
  env: Record<string, string>;
}

export interface ScriptRun {
  servers: ServerCommand[];
  startsOthers: boolean;
}

interface ShellCommand {
  words: string[];
  newChain: boolean;
}

const ASSIGNMENT = /^([A-Za-z_]\w*)=(.*)$/s;
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const ORCHESTRATORS = new Set(['turbo', 'nx', 'lerna', 'rush', 'moon', 'wsrun', 'wireit']);
const SCRIPT_RUNNERS = new Set(['npm-run-all', 'npm-run-all2', 'run-p', 'run-s']);
const PREFIXES = new Set(['cross-env', 'cross-env-shell', 'env', 'exec', 'time', 'nohup', 'sudo', 'export', 'set']);
const ENV_LOADERS = new Set(['dotenv', 'dotenvx', 'env-cmd', 'doppler', 'infisical', 'op']);
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const RUNTIMES = new Set(['node', 'bun', 'deno', 'tsx', 'ts-node', 'nodemon', 'npm', 'pnpm', 'yarn']);
const NOT_SERVERS = new Set([
  ...['tsc', 'tsc-watch', 'tsc-alias', 'tsup', 'tsdown', 'tsdx', 'rollup', 'esbuild', 'unbuild', 'microbundle', 'babel', 'swc', 'ng-packagr'],
  ...['sass', 'postcss', 'tailwindcss', 'graphql-codegen', 'prisma', 'drizzle-kit', 'typedoc'],
  ...['jest', 'vitest', 'mocha', 'ava', 'playwright', 'cypress', 'eslint', 'prettier', 'biome', 'husky', 'lint-staged'],
  ...['electron', 'electron-forge', 'tauri', 'docker', 'docker-compose', 'podman'],
  ...['gradle', 'gradlew', 'mvn', 'mvnw', 'make'],
  ...['wait-on', 'kill-port', 'open-cli', 'rimraf', 'cpx', 'copyfiles', 'shx', 'del-cli'],
  ...['echo', 'printf', 'exit', 'true', 'false', 'test', '[', 'rm', 'cp', 'mv', 'mkdir', 'cat', 'touch', 'ln', 'chmod', 'sleep', 'source', '.', 'open', 'kill', 'wait', 'trap', 'git', 'corepack'],
]);
const CHORE = /^(build|compile|bundle|check|clean|codegen|export|format|generate|i|install|ci|add|lint|migrate|optimize|prepare|sync|test|typecheck|type-check|types)(:.*)?$/;
const OTHER_PACKAGE_FLAGS = /^(--prefix|-C|-w|--workspace|--workspaces|-ws|-r|--recursive|--filter|-F|--dir|--cwd)(=.*)?$/;
const VALUE_FLAGS = new Set(['--prefix', '-C', '-w', '--workspace', '--filter', '-F', '--dir', '--cwd']);
const CONCURRENTLY_VALUE_FLAGS = new Set([
  ...['-n', '--names', '-c', '--prefix-colors', '-p', '--prefix', '-m', '--max-processes', '-l', '--prefix-length', '-t', '--timestamp-format'],
  ...['-s', '--success', '--restart-tries', '--restart-after', '--name-separator', '--default-input-target', '--hide', '--kill-signal', '--ks'],
]);

export function analyzeScript(name: string, scope: ScriptScope): ScriptRun {
  const run: ScriptRun = { servers: [], startsOthers: false };
  expandScript(name, '', {}, scope, new Set(), run);
  return run;
}

function expandScript(name: string, extra: string, env: Record<string, string>, scope: ScriptScope, seen: ReadonlySet<string>, run: ScriptRun): void {
  const script = scope.scripts.get(name);
  if (script == null || seen.has(name)) return;
  expandText(`${script} ${extra}`, env, scope, new Set([...seen, name]), run);
}

function expandText(text: string, env: Record<string, string>, scope: ScriptScope, seen: ReadonlySet<string>, run: ScriptRun): void {
  let cwd = scope.dir;
  let chainEnv = env;
  for (const { words, newChain } of parseShell(text)) {
    if (newChain) {
      cwd = scope.dir;
      chainEnv = env;
    }
    if (words[0] === 'cd') {
      cwd = path.resolve(cwd, words[1] ?? '.');
      continue;
    }
    const command = unwrap(words, chainEnv);
    if (!command.words.length) {
      chainEnv = command.env;
      continue;
    }
    const away = cwd !== scope.dir && fs.existsSync(path.join(cwd, 'package.json'));
    expandCommand(command.words, command.env, away, scope, seen, run);
  }
}

function expandCommand(words: string[], env: Record<string, string>, away: boolean, scope: ScriptScope, seen: ReadonlySet<string>, run: ScriptRun): void {
  const bin = binName(words[0]!);
  const args = words.slice(1);
  const recurse = (text: string): void => expandText(text, env, scope, seen, run);
  if (away) {
    if (!isChore(bin, args) && !(PACKAGE_MANAGERS.has(bin) && args.some((a) => CHORE.test(a)))) run.startsOthers = true;
  } else if (!args.length && /\s/.test(words[0]!)) {
    recurse(words[0]!);
  } else if ((bin === 'sh' || bin === 'bash') && args[0] === '-c') {
    recurse(args[1] ?? '');
  } else if (bin === 'concurrently' || bin === 'conc') {
    for (const child of operands(args, CONCURRENTLY_VALUE_FLAGS)) {
      const shortcut = /^(?:npm|pnpm|yarn|bun|node):(\S+)\s*(.*)$/s.exec(child);
      if (shortcut) expandMatching(shortcut[1]!, shortcut[2]!, env, scope, seen, run);
      else recurse(child);
    }
  } else if (SCRIPT_RUNNERS.has(bin)) {
    for (const child of operands(args, new Set(['--max-parallel']))) {
      const [pattern, ...extra] = child.split(/\s+/).filter((w) => w !== '--');
      if (pattern) expandMatching(pattern, extra.join(' '), env, scope, seen, run);
    }
  } else if (PACKAGE_MANAGERS.has(bin)) {
    expandPackageManager(bin, args, env, scope, seen, run);
  } else if (ORCHESTRATORS.has(bin) && scope.workspaceRoot) {
    run.startsOthers = true;
  } else if (!isChore(bin, args)) {
    run.servers.push({ bin, args, env });
  }
}

function expandPackageManager(bin: string, args: string[], env: Record<string, string>, scope: ScriptScope, seen: ReadonlySet<string>, run: ScriptRun): void {
  const separator = args.indexOf('--');
  const passed = separator < 0 ? [] : args.slice(separator + 1);
  const own = separator < 0 ? args : args.slice(0, separator);
  const positionals: number[] = [];
  for (let i = 0; i < own.length; i += 1) {
    if (VALUE_FLAGS.has(own[i]!)) i += 1;
    else if (!own[i]!.startsWith('-')) positionals.push(i);
  }
  const verbAt = positionals[0];
  if (verbAt === undefined && !own.some((a) => OTHER_PACKAGE_FLAGS.test(a))) return;
  const verb = own[verbAt ?? -1] ?? '';
  const running = verb === 'run' || verb === 'run-script';
  const nameAt = running ? positionals[1] : verbAt;
  const name = own[nameAt ?? -1] ?? '';
  const flagsEnd = bin === 'npm' || nameAt === undefined ? own.length : nameAt;
  if (own.slice(0, flagsEnd).some((a) => OTHER_PACKAGE_FLAGS.test(a)) || (bin === 'yarn' && /^workspaces?$/.test(verb))) {
    if (!positionals.some((i) => CHORE.test(own[i]!))) run.startsOthers = true;
    return;
  }
  const rest = [...(bin === 'npm' || nameAt === undefined ? [] : own.slice(nameAt + 1)), ...passed];
  if (verb === 'exec' || verb === 'x' || verb === 'dlx') {
    const words = passed.length ? passed : own.slice(verbAt! + 1);
    const command = unwrap(words, env);
    if (command.words.length) expandCommand(command.words, command.env, false, scope, seen, run);
  } else if (scope.scripts.has(name) && (running || bin !== 'npm' || verb === 'start')) {
    expandScript(name, rest.map(quote).join(' '), env, scope, seen, run);
  } else if (CHORE.test(name)) {
    return;
  } else if (bin === 'bun' && /[./]/.test(name)) {
    run.servers.push({ bin, args, env });
  } else if (!running && bin !== 'npm' && name) {
    const command = unwrap([name, ...rest], env);
    expandCommand(command.words, command.env, false, scope, seen, run);
  }
}

function expandMatching(pattern: string, extra: string, env: Record<string, string>, scope: ScriptScope, seen: ReadonlySet<string>, run: ScriptRun): void {
  const source = pattern.split(/\*+/).map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  const matches = new RegExp(`^${source}$`);
  for (const name of scope.scripts.keys()) if (matches.test(name)) expandScript(name, extra, env, scope, seen, run);
}

function operands(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (valueFlags.has(args[i]!)) i += 1;
    else if (!args[i]!.startsWith('-')) result.push(args[i]!);
  }
  return result;
}

function isChore(bin: string, args: readonly string[]): boolean {
  if (args.some((a) => /^--(onSuccess|on-success|serve|servedir)\b/.test(a))) return false;
  if (NOT_SERVERS.has(bin)) return true;
  const sub = args.find((a) => !a.startsWith('-'));
  if (bin === 'webpack' || bin === 'rspack') return !/^(serve|server|s|dev)$/.test(sub ?? '');
  if (bin === 'parcel' && sub === 'watch') return true;
  return !RUNTIMES.has(bin) && sub !== undefined && CHORE.test(sub);
}

function unwrap(input: readonly string[], outerEnv: Record<string, string>): { words: string[]; env: Record<string, string> } {
  let words = [...input];
  const env = { ...outerEnv };
  for (;;) {
    const first = words[0];
    if (first === undefined) return { words, env };
    const assignment = ASSIGNMENT.exec(first);
    const bin = binName(first);
    if (assignment) {
      env[assignment[1]!] = assignment[2]!;
      words.shift();
    } else if (PREFIXES.has(bin)) {
      words = dropFlags(words.slice(1));
    } else if (ENV_LOADERS.has(bin)) {
      const separator = words.indexOf('--');
      words = separator >= 0 ? words.slice(separator + 1) : dropFlags(words.slice(1), /^-[efc]$/);
    } else if (PACKAGE_RUNNERS.has(bin)) {
      words = dropFlags(words.slice(1), /^(-p|--package)$/);
    } else {
      return { words, env };
    }
  }
}

function dropFlags(words: readonly string[], withValue?: RegExp): string[] {
  let i = 0;
  while (words[i]?.startsWith('-')) i += withValue?.test(words[i]!) ? 2 : 1;
  return words.slice(i);
}

function binName(word: string): string {
  return path.basename(word).replace(/(.)@.*$/, '$1').replace(/\.(cmd|exe|bat)$/, '');
}

function quote(word: string): string {
  return /[\s"';&|()]/.test(word) ? JSON.stringify(word) : word;
}

function parseShell(text: string): ShellCommand[] {
  const commands: ShellCommand[] = [{ words: [], newChain: true }];
  let word: string | null = null;
  const endWord = (): void => {
    if (word !== null) commands.at(-1)!.words.push(word);
    word = null;
  };
  const pattern = /(\n|&&|\|\||;)|([&|()])|(\s+)|"((?:[^"\\]|\\.)*)"|'([^']*)'|\\(.)|(>+&?|\$\{[^}]*\}|[^\s;&|()"'\\$>]+|[\s\S])/g;
  for (const [, sameChain, newChain, space, double, single, escaped, plain] of text.matchAll(pattern)) {
    if (sameChain !== undefined || newChain !== undefined) {
      endWord();
      commands.push({ words: [], newChain: newChain !== undefined });
    } else if (space !== undefined) {
      endWord();
    } else {
      word = (word ?? '') + (double?.replace(/\\(["\\$`])/g, '$1') ?? single ?? escaped ?? plain ?? '');
    }
  }
  endWord();
  return mergeEmpty(commands);
}

function mergeEmpty(commands: readonly ShellCommand[]): ShellCommand[] {
  const result: ShellCommand[] = [];
  let newChain = false;
  for (const command of commands) {
    newChain ||= command.newChain;
    if (!command.words.length) continue;
    result.push({ words: command.words, newChain });
    newChain = false;
  }
  return result;
}
