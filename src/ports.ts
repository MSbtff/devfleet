import net from 'node:net';
import { execFile } from 'node:child_process';

export interface Listener {
  pid: number;
  command: string;
}

function tryConnect(port: number, host: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const finish = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export async function isPortOpen(port: number, timeoutMs = 500): Promise<boolean> {
  if (await tryConnect(port, '127.0.0.1', timeoutMs)) return true;
  return tryConnect(port, '::1', timeoutMs);
}

export function isPortServing(port: number, settleMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const finish = (serving: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(serving);
    };
    let timer = setTimeout(() => finish(false), 1000);
    socket.once('connect', () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(true), settleMs);
    });
    socket.once('data', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('end', () => finish(false));
  });
}

const run = (cmd: string, args: readonly string[]): Promise<string> =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 }, (_err, stdout) => resolve(stdout));
  });

export function parseNetstat(stdout: string, port: number): number[] {
  const pids = stdout.split('\n').flatMap((line) => {
    const [protocol, local, remote, ...rest] = line.trim().split(/\s+/);
    if (protocol !== 'TCP' || !local?.endsWith(`:${port}`) || !remote?.endsWith(':0')) return [];
    const pid = Number(rest.at(-1));
    return Number.isInteger(pid) && pid > 0 ? [pid] : [];
  });
  return [...new Set(pids)];
}

async function findWindowsListeners(port: number): Promise<Listener[]> {
  const pids = parseNetstat(await run('netstat', ['-ano']), port);
  return Promise.all(
    pids.map(async (pid) => {
      const row = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
      return { pid, command: /^\s*"([^"]+)"/.exec(row)?.[1] ?? '' };
    }),
  );
}

export function findListeners(port: number): Promise<Listener[]> {
  if (process.platform === 'win32') return findWindowsListeners(port);
  return new Promise((resolve) => {
    execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], (err, stdout) => {
      if (err && !stdout) return resolve([]);
      const result: Listener[] = [];
      let current: Listener | null = null;
      for (const line of stdout.split('\n')) {
        if (line.startsWith('p')) {
          current = { pid: Number(line.slice(1)), command: '' };
          result.push(current);
        } else if (line.startsWith('c') && current) {
          current.command = line.slice(1);
        }
      }
      resolve(result.filter((l) => Number.isInteger(l.pid) && l.pid > 0));
    });
  });
}

export function describeListeners(listeners: readonly Listener[]): string {
  return listeners.length ? listeners.map((l) => `PID ${l.pid} ${l.command}`.trim()).join(', ') : 'unknown process';
}
