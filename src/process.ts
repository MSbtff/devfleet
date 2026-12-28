import fs from 'node:fs';
import path from 'node:path';
import { execFile, type ChildProcess } from 'node:child_process';
import { isPortOpen } from './ports.ts';
import { sleep } from './health.ts';

export const IS_WIN = process.platform === 'win32';

export function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

const COMMAND_PATH = /(^|&&?|\|\|?|\()(\s*)([^\s"'&|()<>^]*\/[^\s"'&|()<>^]*)/g;

export function windowsCommand(cmd: string, cwd: string): string {
  return cmd.replace(COMMAND_PATH, (whole, before: string, space: string, file: string) =>
    /^\.{1,2}\//.test(file) || fs.existsSync(path.resolve(cwd, file)) ? `${before}${space}${file.replaceAll('/', '\\')}` : whole,
  );
}

export function shellCommand(cmd: string, cwd: string): string {
  return IS_WIN ? windowsCommand(cmd, cwd) : cmd;
}

const killing = new WeakSet<ChildProcess>();

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || !isRunning(child) || killing.has(child)) return;
  killing.add(child);
  execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, () => {
    killing.delete(child);
    if (isRunning(child)) child.kill('SIGKILL');
  });
}

export function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (IS_WIN) return killTree(child);
  try {
    if (child.pid === undefined) child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
    }
  }
}

export function groupAlive(child: ChildProcess): boolean {
  if (IS_WIN) return isRunning(child) || killing.has(child);
  if (child.pid === undefined) return isRunning(child);
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function waitGroupExit(child: ChildProcess, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (groupAlive(child)) {
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
  return true;
}

export function killPid(pid: number, signal: NodeJS.Signals): void {
  if (!(Number.isInteger(pid) && pid > 0) || pid === process.pid) return;
  try {
    process.kill(pid, signal);
  } catch {
  }
}

export async function waitPortClosed(port: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!(await isPortOpen(port))) return true;
    await sleep(200);
  }
  return !(await isPortOpen(port));
}

export function waitForExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    child.once('error', () => resolve(-1));
    child.once('exit', (code) => resolve(code ?? -1));
  });
}
