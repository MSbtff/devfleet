import fs from 'node:fs';
import path from 'node:path';
import { sleep } from './health.ts';
import type { ActionResult, FleetContext } from './fleet-types.ts';

const IGNORED = new Set(['node_modules', 'generated', '__pycache__']);
const IGNORED_OUTSIDE_SRC = new Set(['build', 'target', 'out', 'dist', 'bin', 'logs']);
const MAX_CPU_SHARE = 0.02;
const MAX_HELD_POLLS = 5;

export type Snapshot = Map<string, string>;

export function takeSnapshot(paths: readonly string[], root: string): Snapshot {
  const files: Snapshot = new Map();
  const add = (file: string) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat?.isFile()) files.set(file, `${stat.mtimeMs}:${stat.size}`);
  };
  const walk = (dir: string, inSrc: boolean) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const { name } = entry;
      if (name.startsWith('.') || name.endsWith('~') || name.endsWith('.log')) continue;
      const file = path.join(dir, name);
      if (!entry.isDirectory()) attempt(() => add(file));
      else if (!IGNORED.has(name) && (inSrc || !IGNORED_OUTSIDE_SRC.has(name))) {
        attempt(() => walk(file, inSrc || name === 'src'));
      }
    }
  };
  for (const target of paths) {
    attempt(() => {
      if (fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) {
        walk(target, path.relative(root, target).split(path.sep).includes('src'));
      } else add(target);
    });
  }
  return files;
}

function attempt(action: () => void): void {
  try {
    action();
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (!code) throw err;
  }
}

export function changedFiles(before: Snapshot, after: Snapshot): string[] {
  const changed = [...after].filter(([file, stamp]) => before.get(file) !== stamp).map(([file]) => file);
  return [...changed, ...[...before.keys()].filter((file) => !after.has(file))];
}

export interface WatcherOptions {
  intervalMs: number;
  watched(): string[];
  isReady(): boolean;
  restart(names: readonly string[], signal: AbortSignal): Promise<ActionResult>;
}

export function createWatcher(ctx: FleetContext, { intervalMs, watched, isReady, restart }: WatcherOptions): { run(): Promise<void> } {
  const seen = new Map<string, { built: Snapshot; last: Snapshot }>();
  const queue = new Map<string, string[]>();
  let held = 0;
  let active: { names: readonly string[]; cancel: AbortController } | null = null;

  function register(name: string, files: Snapshot): void {
    seen.set(name, { built: files, last: files });
    const watch = ctx.service(name).watch!;
    const missing = watch.explicit ? watch.paths.filter((p) => !fs.existsSync(p)) : [];
    for (const p of missing) ctx.logger.warn(name, `watch path not found: ${path.relative(ctx.config.root, p) || '.'}`);
    if (!files.size && !missing.length) ctx.logger.warn(name, 'nothing to watch; set watch to the folders with its source');
  }

  function check(name: string): boolean {
    const files = takeSnapshot(ctx.service(name).watch!.paths, ctx.config.root);
    const entry = seen.get(name);
    if (!entry) {
      register(name, files);
      return true;
    }
    const settled = !changedFiles(entry.last, files).length;
    entry.last = files;
    if (!settled) return false;
    const changed = changedFiles(entry.built, files);
    if (!changed.length) return true;
    entry.built = files;
    queue.set(name, [...new Set([...(queue.get(name) ?? []), ...changed])]);
    if (active?.names.includes(name)) active.cancel.abort();
    return true;
  }

  function describe(name: string, files: readonly string[]): string {
    const first = path.relative(ctx.service(name).dir, files[0]!);
    const more = files.length > 1 ? ` (+${files.length - 1} more)` : '';
    return `${first}${more} changed; ${ctx.service(name).build ? 'rebuilding' : 'restarting'}`;
  }

  function dispatch(settled: boolean): void {
    if (active || !queue.size || !isReady()) return;
    if (!settled && held < MAX_HELD_POLLS) {
      held += 1;
      return;
    }
    held = 0;
    const batch = new Map(queue);
    queue.clear();
    for (const name of batch.keys()) {
      const status = ctx.state.get(name)?.status;
      if (status === 'stopped' || status === 'external') batch.delete(name);
    }
    if (!batch.size) return;
    for (const [name, files] of batch) ctx.logger.info(name, describe(name, files));
    const names = [...batch.keys()];
    const cancel = new AbortController();
    const onStop = () => cancel.abort();
    ctx.abort.signal.addEventListener('abort', onStop, { once: true });
    active = { names, cancel };
    void restart(names, cancel.signal).finally(() => {
      ctx.abort.signal.removeEventListener('abort', onStop);
      active = null;
      if (!cancel.signal.aborted) return;
      for (const [name, files] of batch) queue.set(name, [...new Set([...(queue.get(name) ?? []), ...files])]);
    });
  }

  async function run(): Promise<void> {
    while (!ctx.stopping) {
      let spent = 0;
      let settled = true;
      for (const name of watched()) {
        const startedAt = performance.now();
        settled = check(name) && settled;
        spent += performance.now() - startedAt;
        await new Promise((resolve) => setImmediate(resolve));
        if (ctx.stopping) return;
      }
      dispatch(settled);
      await sleep(Math.max(intervalMs, spent / MAX_CPU_SHARE), ctx.abort.signal);
    }
  }

  return { run };
}
