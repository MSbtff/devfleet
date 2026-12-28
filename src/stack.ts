import fs from 'node:fs';
import path from 'node:path';
import type { AppFacts } from './detectors.ts';

export interface ComposeService {
  name: string;
  buildDir: string | null;
  image: string | null;
  dependsOn: string[];
  containerPort: number | null;
  envPort: number | null;
}

export interface StackContext {
  root: string;
  envVars: Record<string, string>;
  jar: boolean;
  composeFor: (dir: string) => ComposeService | undefined;
}

export interface StackApp {
  dir: string;
  runDir: string;
  cmd: string;
  port: number | null;
  health: string | null;
  build: { cmd: string; dir: string } | null;
  jar: string | null;
  env: Record<string, string>;
  facts: AppFacts | null;
  warnings: string[];
}

export interface Stack {
  id: 'spring' | 'node' | 'python';
  label: string;
  detect: (dir: string, files: ReadonlySet<string>, ctx: StackContext) => StackApp | null;
}

export function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function toPort(value: string | null | undefined): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

export function expandShellVars(text: string, env: Record<string, string | undefined>): string {
  return text.replace(
    /\$\{(\w+)(?::?-([^}]*))?\}|\$(\w+)/g,
    (whole, braced: string | undefined, fallback: string | undefined, bare: string | undefined) =>
      env[braced ?? bare ?? ''] ?? fallback ?? whole,
  );
}

export function keepPort(port: number, envVars: Record<string, string>): Record<string, string> {
  return envVars.PORT == null || toPort(envVars.PORT) === port ? {} : { PORT: String(port) };
}

export function slashPath(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join('/');
}
