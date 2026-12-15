import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { IS_WIN } from './process.ts';
import type { Config } from './types.ts';

export function findJar(dir: string, pattern: string): string | null {
  const folder = path.resolve(dir, path.dirname(pattern));
  const base = path.basename(pattern);
  const regex = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
  let entries: string[];
  try {
    entries = fs.readdirSync(folder);
  } catch {
    return null;
  }
  const candidates = entries
    .filter((f) => regex.test(f) && !/-(plain|sources|javadoc)\.jar$/.test(f))
    .flatMap((f) => {
      const stat = fs.statSync(path.join(folder, f), { throwIfNoEntry: false });
      return stat?.isFile() ? [{ file: path.join(folder, f), mtime: stat.mtimeMs }] : [];
    })
    .sort((a, b) => b.mtime - a.mtime);
  return candidates[0]?.file ?? null;
}

export function shellQuote(arg: string): string {
  if (IS_WIN) return `"${arg}"`;
  return /^[A-Za-z0-9_./:=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function javaPath(env: NodeJS.ProcessEnv): string {
  return env.JAVA_HOME ? path.join(env.JAVA_HOME, 'bin', 'java') : 'java';
}

export function javaCommand(env: NodeJS.ProcessEnv, javaOpts: string, jar: string, extra: readonly string[] = []): string {
  return [shellQuote(javaPath(env)), ...extra.map(shellQuote), javaOpts.trim(), '-jar', shellQuote(jar)].filter(Boolean).join(' ');
}

const openJ9Checks = new Map<string, Promise<boolean>>();

export function isOpenJ9(java: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  let check = openJ9Checks.get(java);
  if (!check) {
    check = new Promise((resolve) => {
      execFile(java, ['-version'], { env, timeout: 10_000, windowsHide: true }, (err, stdout, stderr) =>
        resolve(!err && /OpenJ9/.test(`${stdout}${stderr}`)),
      );
    });
    openJ9Checks.set(java, check);
  }
  return check;
}

export function openJ9Options(javaOpts: string, cacheDir: string): string[] {
  const options: string[] = [];
  if (!/(?:^|\s)-Xshareclasses/.test(javaOpts) && !cacheDir.includes(',')) {
    options.push(`-Xshareclasses:name=devfleet,cacheDir=${cacheDir},nonfatal`);
  }
  if (!/(?:^|\s)-Xtune:/.test(javaOpts)) options.push('-Xtune:virtualized');
  return options;
}

const HEAP_LIMIT = /(?:^|\s)(?:-Xmx\S|-XX:MaxHeapSize=|-XX:MaxRAM=|-XX:MaxRAMPercentage=)/;
const GB = 1024 ** 3;

export function heapWarning(
  services: readonly Pick<Config['services'][string], 'jar' | 'javaOpts' | 'env'>[],
  env: NodeJS.ProcessEnv,
  totalMemory: number = os.totalmem(),
): string | null {
  const inherited = `${env.JAVA_TOOL_OPTIONS ?? ''} ${env.JDK_JAVA_OPTIONS ?? ''}`;
  const uncapped = services.filter(
    (svc) =>
      svc.jar &&
      ![svc.javaOpts, inherited, svc.env.JAVA_TOOL_OPTIONS ?? '', svc.env.JDK_JAVA_OPTIONS ?? ''].some((o) => HEAP_LIMIT.test(o)),
  );
  if (uncapped.length * GB <= totalMemory / 2) return null;
  const each = Number((totalMemory / 4 / GB).toFixed(1));
  const total = Number((totalMemory / GB).toFixed(1));
  return (
    `${uncapped.length} jar services have no heap limit, so each may grow to ${each} GB (a quarter of this machine's ${total} GB). ` +
    'If memory runs short, cap them with the top-level java_opts, e.g. java_opts: -Xmx256m -XX:+UseSerialGC -XX:TieredStopAtLevel=1.'
  );
}

export function describeCommand(svc: Pick<Config['services'][string], 'cmd' | 'jar' | 'javaOpts'>): string {
  return svc.jar ? ['java', svc.javaOpts.trim(), '-jar', svc.jar].filter(Boolean).join(' ') : svc.cmd;
}
