import { sleep } from './health.ts';
import { formatSeconds } from './format.ts';
import type { FleetContext } from './fleet-types.ts';

const RESTART_RESET_MS = 60_000;
const MAX_RESTART_DELAY_MS = 30_000;

export interface PendingRestart {
  cancel: AbortController;
  done: Promise<void>;
}

export interface AutoRestartOptions {
  restartDelayMs: number;
  isBusy(name: string): boolean;
  stopOne(name: string, force: boolean): Promise<void>;
  startAgain(name: string, signal?: AbortSignal): Promise<boolean>;
  onSettled(): void;
}

export interface AutoRestarts {
  readonly pending: ReadonlyMap<string, PendingRestart>;
  schedule(name: string): void;
}

export function createAutoRestarts(
  ctx: FleetContext,
  { restartDelayMs, isBusy, stopOne, startAgain, onSettled }: AutoRestartOptions,
): AutoRestarts {
  const autoRestarts = new Map<string, PendingRestart>();

  function autoRestart(name: string): void {
    if (isBusy(name) || autoRestarts.has(name) || ctx.stopping) return;
    const cancel = new AbortController();
    const onStop = () => cancel.abort();
    ctx.abort.signal.addEventListener('abort', onStop, { once: true });
    const done = runAutoRestart(name, cancel.signal).finally(() => {
      ctx.abort.signal.removeEventListener('abort', onStop);
      autoRestarts.delete(name);
      onSettled();
    });
    autoRestarts.set(name, { cancel, done });
  }

  async function runAutoRestart(name: string, cancelled: AbortSignal): Promise<void> {
    const svc = ctx.service(name);
    const st = ctx.state.get(name);
    let attempts = st?.readyAt && Date.now() - st.readyAt >= RESTART_RESET_MS ? 0 : (st?.attempts ?? 0);
    try {
      while (!cancelled.aborted) {
        if (attempts >= svc.maxRestarts) {
          ctx.logger.error(name, `not restarting: gave up after ${attempts} automatic restart(s) (max_restarts: ${svc.maxRestarts})`);
          ctx.set(name, { status: 'crashed' });
          return;
        }
        attempts += 1;
        const delay = Math.min(restartDelayMs * 2 ** (attempts - 1), MAX_RESTART_DELAY_MS);
        ctx.set(name, { status: 'restarting', attempts });
        ctx.logger.warn(name, `restarting in ${formatSeconds(delay)} (attempt ${attempts}/${svc.maxRestarts})`);
        await sleep(delay, cancelled);
        if (cancelled.aborted) return;
        ctx.set(name, { restarts: (ctx.state.get(name)?.restarts ?? 0) + 1 });
        await stopOne(name, false);
        if (cancelled.aborted) return;
        if (await startAgain(name, cancelled)) return;
      }
    } finally {
      ctx.set(name, { attempts });
      if (cancelled.aborted && ctx.state.get(name)?.status === 'restarting') ctx.set(name, { status: 'crashed' });
    }
  }

  return { pending: autoRestarts, schedule: autoRestart };
}
