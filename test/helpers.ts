import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFile, type ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../src/config.ts';
import type { Config } from '../src/types.ts';

export const FAKE = fileURLToPath(new URL('./fixtures/fake-service.ts', import.meta.url));
export const IS_WIN = process.platform === 'win32';
const CTRL_C = fileURLToPath(new URL('./fixtures/ctrl-c.ps1', import.meta.url));
export const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

export const fake = (flags: string): string =>
  `${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} ${flags}`;

export function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

export function tempDir(prefix = 'devfleet-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function write(root: string, rel: string, text: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

export interface Setup {
  config: Config;
  out: PassThrough;
  output: () => string;
  root: string;
}

export function setup(raw: Record<string, unknown>, root: string = tempDir()): Setup {
  const config = normalizeConfig(raw, root);
  assert.deepEqual(config.errors, []);
  const out = new PassThrough();
  let text = '';
  out.on('data', (chunk) => (text += chunk));
  return { config, out, output: () => text, root };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function pressCtrlC(child: ChildProcess): Promise<void> {
  if (!IS_WIN) {
    child.kill('SIGINT');
    return Promise.resolve();
  }
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', CTRL_C, '-TargetId', String(child.pid)];
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', args, { windowsHide: true }, (err, stdout, stderr) =>
      err ? reject(new Error(`Ctrl+C를 보내지 못함: ${err.message}\n${stdout}${stderr}`)) : resolve(),
    );
  });
}
