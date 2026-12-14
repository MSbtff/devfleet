import type { ChildProcess } from 'node:child_process';
import { isPortOpen } from './ports.ts';
import { sleep } from './health.ts';

export const IS_WIN = process.platform === 'win32';

export function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

export function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (IS_WIN || child.pid === undefined) child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
    }
  }
}

export function groupAlive(child: ChildProcess): boolean {
  if (IS_WIN || child.pid === undefined) return isRunning(child);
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
