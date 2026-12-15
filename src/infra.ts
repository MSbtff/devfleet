import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { sleep } from './health.ts';
import { waitForExit } from './process.ts';
import { isRecord, type Infra } from './types.ts';
import type { FleetContext } from './fleet-types.ts';

export const INFRA = 'infra';

export interface ContainerState {
  service: string;
  state: string;
  health: string;
  exitCode: number;
}

export interface InfraVerdict {
  ready: boolean;
  failures: string[];
  waiting: string[];
}

export function composeArgs(infra: Infra, action: string, extra: readonly string[] = []): string[] {
  return ['compose', ...infra.composeFiles.flatMap((f) => ['-f', f]), action, ...extra, ...infra.services];
}

export function parseComposePs(output: string): ContainerState[] {
  const text = output.trim();
  if (!text) return [];
  const items: unknown[] = text.startsWith('[')
    ? (JSON.parse(text) as unknown[])
    : text
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as unknown);
  return items.filter(isRecord).map((item) => ({
    service: String(item.Service ?? ''),
    state: String(item.State ?? '').toLowerCase(),
    health: String(item.Health ?? '').toLowerCase(),
    exitCode: Number(item.ExitCode ?? 0),
  }));
}

export function evaluateInfra(containers: readonly ContainerState[], services: readonly string[]): InfraVerdict {
  const failures: string[] = [];
  const waiting: string[] = [];
  for (const service of services) {
    const mine = containers.filter((c) => c.service === service);
    if (!mine.length) {
      waiting.push(`${service} (no container)`);
      continue;
    }
    for (const c of mine) {
      if (c.state === 'exited' && c.exitCode === 0) continue;
      if (c.state === 'exited' || c.state === 'dead') failures.push(`${service}: exited (exit ${c.exitCode})`);
      else if (c.health === 'unhealthy') failures.push(`${service}: unhealthy`);
      else if (c.state === 'running' && (c.health === '' || c.health === 'healthy')) continue;
      else waiting.push(`${service} (${c.health ? `${c.state}, ${c.health}` : c.state})`);
    }
  }
  return { ready: !failures.length && !waiting.length, failures, waiting };
}

export function readInfraState(infra: Infra, cwd: string): Promise<ContainerState[]> {
  return new Promise((resolve, reject) => {
    execFile(
      'docker',
      composeArgs(infra, 'ps', ['--all', '--format', 'json']),
      { cwd, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr.trim() || err.message));
        try {
          resolve(parseComposePs(stdout));
        } catch (parseError) {
          reject(parseError as Error);
        }
      },
    );
  });
}

export interface InfraHooks {
  onChild(child: ChildProcess | null): void;
  onStarted(): void;
}

export async function startInfra(ctx: FleetContext, hooks: InfraHooks): Promise<boolean> {
  const infraConfig = ctx.config.infra;
  if (!infraConfig?.services.length) return true;
  ctx.logger.info(INFRA, `docker compose up: ${infraConfig.services.join(', ')}`);
  const child = spawn('docker', composeArgs(infraConfig, 'up', ['-d']), {
    cwd: ctx.config.root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  hooks.onChild(child);
  ctx.logger.attach(INFRA, child.stdout);
  ctx.logger.attach(INFRA, child.stderr);
  const code = await waitForExit(child);
  hooks.onChild(null);
  if (ctx.stopping) return false;
  if (code !== 0) {
    ctx.logger.error(INFRA, 'docker compose up failed. Check that Docker is running and the compose file is valid.');
    ctx.logger.dumpTail(INFRA);
    return false;
  }
  hooks.onStarted();

  const startedAt = Date.now();
  const deadline = startedAt + infraConfig.timeout * 1000;
  let lastWaiting = '';
  for (;;) {
    if (ctx.stopping) return false;
    let verdict: InfraVerdict;
    try {
      verdict = evaluateInfra(await readInfraState(infraConfig, ctx.config.root), infraConfig.services);
    } catch (err) {
      ctx.logger.error(INFRA, `could not read container state: ${(err as Error).message}`);
      return false;
    }
    if (verdict.failures.length) {
      ctx.logger.error(INFRA, `not ready: ${verdict.failures.join(', ')}`);
      ctx.logger.system(`  To investigate: docker compose logs ${verdict.failures.map((f) => f.split(':')[0]).join(' ')}`);
      return false;
    }
    if (verdict.ready) break;
    const waiting = verdict.waiting.join(', ');
    if (waiting !== lastWaiting) ctx.logger.info(INFRA, `waiting for: ${waiting}`);
    lastWaiting = waiting;
    if (Date.now() >= deadline) {
      ctx.logger.error(INFRA, `not ready after ${infraConfig.timeout}s: ${waiting}`);
      return false;
    }
    await sleep(1000, ctx.abort.signal);
  }
  ctx.logger.ok(INFRA, `ready in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  return true;
}
