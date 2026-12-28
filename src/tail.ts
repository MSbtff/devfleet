import fs from 'node:fs';
import type { Writable } from 'node:stream';
import { sleep } from './health.ts';

const CHUNK = 64 * 1024;
const NEWLINE = 10;

function readRange(fd: number, start: number, end: number): Buffer {
  const buffer = Buffer.alloc(end - start);
  let read = 0;
  while (read < buffer.length) {
    const count = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
    if (!count) break;
    read += count;
  }
  return buffer.subarray(0, read);
}

function startOfLastLines(fd: number, size: number, lines: number): number {
  if (!lines) return size;
  let found = 0;
  for (let end = size; end > 0; end -= CHUNK) {
    const start = Math.max(0, end - CHUNK);
    const chunk = readRange(fd, start, end);
    for (let i = chunk.length - 1; i >= 0; i -= 1) {
      if (chunk[i] !== NEWLINE || start + i === size - 1) continue;
      found += 1;
      if (found === lines) return start + i + 1;
    }
  }
  return 0;
}

export interface TailOptions {
  lines: number;
  follow?: boolean;
  signal?: AbortSignal;
  intervalMs?: number;
}

export async function tail(file: string, out: Writable, { lines, follow = false, signal, intervalMs = 250 }: TailOptions): Promise<void> {
  let position: number | null = null;
  do {
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const { size } = fs.fstatSync(fd);
        position ??= startOfLastLines(fd, size, lines);
        if (size < position) position = 0;
        while (position < size) {
          const data = readRange(fd, position, Math.min(size, position + CHUNK));
          if (!data.length) break;
          position += data.length;
          if (!out.write(data)) await new Promise((resolve) => out.once('drain', resolve));
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      if (!follow || position === null) throw err;
    }
    if (follow) await sleep(intervalMs, signal);
  } while (follow && !signal?.aborted);
}
