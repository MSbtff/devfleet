import path from 'node:path';
import type { Status, SummaryRow } from './fleet-types.ts';

export function displayPath(root: string, target: string): string {
  const rel = path.relative(root, target);
  if (!rel) return '.';
  return rel.startsWith('..') || path.isAbsolute(rel) ? target : rel;
}

export function formatSeconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(1))}s`;
}

const STATUS_LABEL: Record<Status, string> = {
  waiting: '… waiting',
  building: '… building',
  starting: '… starting',
  ready: '✔ ready',
  external: '↺ external',
  failed: '✖ failed',
  skipped: '– skipped',
  crashed: '✖ crashed',
  restarting: '↻ restarting',
  stopping: '… stopping',
  stopped: '■ stopped',
};

export function statusLabel(status: Status): string {
  return STATUS_LABEL[status];
}

export function formatSummary(rows: readonly SummaryRow[]): string {
  const header = ['SERVICE', 'STATUS', 'PORT', 'READY', 'PID'];
  const body = rows.map((r) => [
    r.name,
    STATUS_LABEL[r.status],
    r.port == null ? '' : String(r.port),
    r.readySeconds == null ? '' : `${r.readySeconds}s`,
    r.container ? 'container' : r.pid == null ? '' : String(r.pid),
  ]);
  return formatTable([header, ...body]);
}

export function formatTable(rows: readonly (readonly string[])[]): string {
  const columns = Math.max(...rows.map((r) => r.length));
  const widths = Array.from({ length: columns }, (_, i) => Math.max(...rows.map((r) => displayWidth(r[i] ?? ''))));
  return rows
    .map((row) =>
      row
        .map((cell, i) => cell + ' '.repeat(Math.max(0, (widths[i] ?? 0) - displayWidth(cell))))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿＀-｠]/.test(ch) ? 2 : 1;
  return width;
}
