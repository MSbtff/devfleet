import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { isPortOpen } from './ports.ts';
import { checkOnce } from './health.ts';
import { stopDaemons, withDaemonRegistry } from './gradle.ts';
import { displayPath, formatSeconds } from './format.ts';
import { IS_WIN, killGroup, shellCommand, waitForExit, waitGroupExit } from './process.ts';
import type { FleetContext } from './fleet-types.ts';

interface BuildToken {
  cancelled: boolean;
  child: ChildProcess | null;
}

export interface StartupBuild {
  promise: Promise<boolean>;
  cancel: () => void;
}

export interface Builds {
  readonly startup: ReadonlyMap<string, StartupBuild>;
  run(name: string, options?: { startup?: boolean }): Promise<boolean>;
  begin(name: string): void;
  interrupt(force: boolean): Promise<void>;
  finish(force: boolean): Promise<void>;
  kill(): void;
}

export interface BuildsOptions {
  rebuildsExpected(): boolean;
}

export function createBuilds(ctx: FleetContext, { rebuildsExpected }: BuildsOptions): Builds {
  const builds = new Set<ChildProcess>();
  let buildSlots = ctx.config.buildConcurrency;
  const buildQueue: (() => void)[] = [];
  let pendingBuilds = 0;
  const daemonDir = ctx.config.gradleDaemon === 'keep' ? null : path.join(ctx.config.root, '.devfleet', 'gradle-daemons');
  let daemonStop: Promise<void> | null = null;
  const startupBuilds = new Map<string, StartupBuild>();

  async function buildSlot(): Promise<void> {
    while (buildSlots === 0) await new Promise<void>((resolve) => buildQueue.push(resolve));
    buildSlots -= 1;
  }

  function releaseBuildSlot(): void {
    buildSlots += 1;
    buildQueue.shift()?.();
  }

  async function buildService(name: string, { startup = false, token }: { startup?: boolean; token?: BuildToken } = {}): Promise<boolean> {
    const svc = ctx.service(name);
    const build = svc.build!;
    pendingBuilds += 1;
    await buildSlot();
    try {
      if (daemonStop) await daemonStop;
      if (ctx.stopping || token?.cancelled) return false;
      if (startup && svc.port && (await isPortOpen(svc.port)) && (await checkOnce(svc.health))) {
        ctx.logger.info(name, `already running on port ${svc.port}; skipping the build`);
        return true;
      }
      if (ctx.stopping || token?.cancelled) return false;
      let env: NodeJS.ProcessEnv;
      try {
        env = ctx.serviceEnv(name);
        if (daemonDir) env = withDaemonRegistry(env, daemonDir);
      } catch (err) {
        ctx.logger.error(name, (err as Error).message);
        return false;
      }
      if (!fs.existsSync(build.dir)) {
        ctx.logger.error(name, `build directory not found: ${build.dir}`);
        return false;
      }
      if (startup && ctx.state.get(name)?.status === 'waiting') ctx.set(name, { status: 'building' });
      ctx.logger.info(name, `building: ${build.cmd}  (${displayPath(ctx.config.root, build.dir)})`);
      const startedAt = Date.now();
      const child = spawn(shellCommand(build.cmd, build.dir), {
        cwd: build.dir,
        env,
        shell: true,
        detached: !IS_WIN,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      builds.add(child);
      if (token) token.child = child;
      ctx.logger.attach(name, child.stdout);
      ctx.logger.attach(name, child.stderr);
      const code = await waitForExit(child);
      builds.delete(child);
      if (token) token.child = null;
      if (ctx.state.get(name)?.status === 'building') ctx.set(name, { status: 'waiting' });
      if (ctx.stopping || token?.cancelled) return false;
      if (code !== 0) {
        ctx.logger.error(name, `build failed (${code === -1 ? 'could not run it' : `code ${code}`})`);
        ctx.logger.dumpTail(name);
        return false;
      }
      ctx.logger.ok(name, `built in ${formatSeconds(Date.now() - startedAt)}`);
      return true;
    } finally {
      releaseBuildSlot();
      pendingBuilds -= 1;
      if (pendingBuilds === 0) setTimeout(() => void stopBuildDaemons(), 0);
    }
  }

  function stopBuildDaemons({ force = false, shutdown = false } = {}): Promise<void> {
    if (!daemonDir) return Promise.resolve();
    if (daemonStop && !(force && shutdown)) return daemonStop;
    if (!shutdown && (pendingBuilds || ctx.stopping)) return Promise.resolve();
    if (!shutdown && ctx.config.gradleDaemon === 'auto' && rebuildsExpected()) return Promise.resolve();
    const current: Promise<void> = (async () => {
      const pids = await stopDaemons(daemonDir, { force });
      if (pids.length) {
        const which = pids.length === 1 ? 'the Gradle daemon' : `${pids.length} Gradle daemons`;
        const them = pids.length === 1 ? 'it' : 'them';
        ctx.logger.system(`stopped ${which} the builds used (PID ${pids.join(', ')}) to free memory; set gradle_daemon: keep to keep ${them}`);
      }
    })().finally(() => {
      if (daemonStop === current) daemonStop = null;
    });
    daemonStop = current;
    return current;
  }

  function startBuild(name: string): void {
    const token: BuildToken = { cancelled: false, child: null };
    const promise = buildService(name, { startup: true, token });
    startupBuilds.set(name, {
      promise,
      cancel: () => {
        if (token.cancelled) return;
        token.cancelled = true;
        if (token.child) {
          ctx.logger.info(name, 'cancelling the build');
          killGroup(token.child, 'SIGINT');
        }
      },
    });
  }

  async function stopBuild(child: ChildProcess): Promise<void> {
    if (await waitGroupExit(child, 10_000)) return;
    killGroup(child, 'SIGTERM');
    if (!(await waitGroupExit(child, 5000))) killGroup(child, 'SIGKILL');
    await waitGroupExit(child, 3000);
  }

  return {
    startup: startupBuilds,
    run: (name, { startup = false } = {}) => buildService(name, { startup }),
    begin: startBuild,
    async interrupt(force) {
      if (force || !ctx.interrupted) for (const child of builds) killGroup(child, force ? 'SIGKILL' : 'SIGINT');
      await Promise.all([...builds].map(stopBuild));
    },
    async finish(force) {
      if (!force) await daemonStop;
      await stopBuildDaemons({ force, shutdown: true });
    },
    kill() {
      for (const child of builds) killGroup(child, 'SIGKILL');
      if (daemonDir) void stopDaemons(daemonDir, { force: true });
    },
  };
}
