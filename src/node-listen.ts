import fs from 'node:fs';
import path from 'node:path';
import type { ServerCommand } from './node-script.ts';
import { readText, toPort } from './stack.ts';

export interface ListenPort {
  port: number;
  envName: string | null;
}

const SOURCE = /\.[cm]?[jt]sx?$/;
const EXTENSIONS = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'];
const BUILD_DIRS = /^(\.\/)?(dist|build|out|lib)\//;
const ENV_REF = /process\.env(?:\.(\w+)|\[\s*["'](\w+)["']\s*\])/g;
const RADIX = /,\s*10\s*\)/g;

export function listenPort(server: ServerCommand, dir: string, env: Record<string, string | undefined>): ListenPort | null {
  const entry = entryFile(server, dir);
  const text = entry && readText(entry);
  if (!text) return null;
  const code = stripComments(text);
  const found = new Map<string, ListenPort | null>();
  for (const expr of listenArgs(code)) {
    const port = evaluate(resolveName(expr, code), env);
    found.set(port ? `${port.port}:${port.envName}` : 'unknown', port);
  }
  return found.size === 1 ? [...found.values()][0]! : null;
}

function entryFile(server: ServerCommand, dir: string): string | null {
  for (const arg of server.args) {
    if (arg.startsWith('-')) continue;
    const file = resolveSource(dir, arg);
    if (file) return file;
  }
  if (server.bin === 'nest') return nestEntry(dir);
  if (['node', 'nodemon', 'tsx', 'ts-node', 'ts-node-dev', 'node-dev', 'bun'].includes(server.bin)) {
    const main = packageMain(dir);
    return main ? resolveSource(dir, main) : null;
  }
  return null;
}

function resolveSource(dir: string, arg: string): string | null {
  if (!SOURCE.test(arg) && !arg.includes('/')) return null;
  const bare = arg.replace(SOURCE, '');
  const names = [arg, ...EXTENSIONS.map((ext) => bare + ext)];
  if (BUILD_DIRS.test(arg)) names.push(...EXTENSIONS.map((ext) => bare.replace(BUILD_DIRS, 'src/') + ext));
  const found = names.map((name) => path.resolve(dir, name)).find((file) => isFile(file));
  return found ?? null;
}

function nestEntry(dir: string): string | null {
  let sourceRoot = 'src';
  let entry = 'main';
  try {
    const cli: unknown = JSON.parse(readText(path.join(dir, 'nest-cli.json')) ?? '{}');
    if (cli && typeof cli === 'object') {
      const { sourceRoot: root, entryFile } = cli as Record<string, unknown>;
      if (typeof root === 'string') sourceRoot = root;
      if (typeof entryFile === 'string') entry = entryFile;
    }
  } catch {
    return null;
  }
  return resolveSource(dir, `${sourceRoot}/${entry}.ts`);
}

function packageMain(dir: string): string | null {
  try {
    const pkg: unknown = JSON.parse(readText(path.join(dir, 'package.json')) ?? '{}');
    const main = pkg && typeof pkg === 'object' ? (pkg as Record<string, unknown>).main : undefined;
    return typeof main === 'string' ? main : null;
  } catch {
    return null;
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\/|(^|[^:"'`\\])\/\/.*$/gm, '$1');
}

function listenArgs(code: string): string[] {
  const args: string[] = [];
  for (const match of code.matchAll(/\.listen\s*\(/g)) {
    const first = firstArgument(code, match.index + match[0].length);
    if (!first) continue;
    const port = /^\{([\s\S]*)\}$/.exec(first);
    if (!port) {
      args.push(first);
      continue;
    }
    const key = /\bport\s*:/.exec(port[1]!);
    if (key) args.push(firstArgument(port[1]!, key.index + key[0].length));
    else if (/(^|[,{\s])port\s*(,|$)/.test(port[1]!)) args.push('port');
  }
  return args;
}

function firstArgument(code: string, start: number): string {
  let depth = 0;
  for (let i = start; i < code.length; i += 1) {
    const ch = code[i]!;
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) {
      if (depth === 0) return code.slice(start, i).trim();
      depth -= 1;
    } else if ((ch === ',' || ch === ';') && depth === 0) return code.slice(start, i).trim();
  }
  return code.slice(start).trim();
}

function resolveName(expr: string, code: string): string {
  if (!/^[A-Za-z_$][\w$]*$/.test(expr)) return expr;
  const definitions = [...code.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${expr.replace(/\$/g, '\\$')}\\s*(?::\\s*\\w+\\s*)?=`, 'g'))];
  if (definitions.length !== 1) return expr;
  const at = definitions[0]!;
  const start = at.index + at[0].length;
  const value = code.slice(start).trimStart();
  return firstArgument(value.split(/(?<![|?(,])[ \t]*\r?\n(?!\s*(?:\|\||\?\?|\)))/)[0]!, 0);
}

function evaluate(expr: string, env: Record<string, string | undefined>): ListenPort | null {
  const names = new Set([...expr.matchAll(ENV_REF)].map((m) => m[1] ?? m[2]!));
  if (names.size > 1) return null;
  const envName = names.size ? [...names][0]! : null;
  const rest = expr.replace(ENV_REF, '').replace(RADIX, ')').replace(/\b(Number|parseInt|String)\s*\(/g, '(');
  if (/[A-Za-z_$]/.test(rest.replace(/(["'`])\d*\1/g, ''))) return null;
  const literals = [...rest.matchAll(/(?<![\w.])\d+(?![\w.])/g)].map((m) => toPort(m[0]));
  if (literals.length > 1 || literals.some((port) => port === null)) return null;
  const fromEnv = envName ? toPort(env[envName]) : null;
  if (envName && fromEnv && envName !== 'PORT') return { port: fromEnv, envName: null };
  const literal = literals[0] ?? null;
  if (literal) return { port: literal, envName };
  return null;
}
