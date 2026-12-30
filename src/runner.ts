import { spawn, type ChildProcess } from 'node:child_process';
import { readEnvFile } from './config.ts';
import { resolveTargets, waves } from './graph.ts';
import { Logger } from './logger.ts';
import { composeArgs, INFRA, startInfra } from './infra.ts';
import { heapWarning } from './java.ts';
import { groupAlive, isRunning, killGroup, waitForExit } from './process.ts';
import { createBuilds } from './builds.ts';
import { createLauncher } from './services.ts';
import { createContainers, resolveLocal, stopContainers } from './containers.ts';
import { createAutoRestarts } from './auto-restart.ts';
import { createWatcher } from './watch.ts';
import type { Config } from './types.ts';
import type {
  ActionResult,
  Fleet,
  FleetContext,
  Plan,
  RestartOptions,
  ServiceState,
  StartOptions,
  StopOptions,
  SummaryRow,
  UpOptions,
} from './fleet-types.ts';

export type * from './fleet-types.ts';

export function planUp(config: Config, names: readonly string[] = [], { deps = true }: { deps?: boolean } = {}): Plan {
  const targets = resolveTargets(config, names, { withDeps: deps });
  const inTargets = new Set(targets);
  const external: string[] = [];
  for (const name of targets) {
    for (const dep of config.services[name]!.dependsOn) {
      if (!inTargets.has(dep) && !external.includes(dep)) external.push(dep);
    }
  }
  return { targets, external, waves: waves(config.services, targets) };
}

export function startFleet(config: Config, names: readonly string[] = [], opts: UpOptions = {}): Fleet {
  const {
    deps = true,
    infra = true,
    stopInfra = false,
    quiet = false,
    only = null,
    out = process.stdout,
    color,
    externalTimeoutMs = 30_000,
    restartDelayMs = 1000,
    build: buildFirst = true,
    watch = false,
    watchIntervalMs = 500,
    local = null,
  } = opts;
  const plan = planUp(config, names, { deps });
  const service = (name: string) => config.services[name]!;
  const localNames = local && resolveLocal(config, plan.targets, local);
  const logger = new Logger({
    out,
    color,
    names: [...new Set([...plan.targets, ...plan.external, ...Object.keys(config.services)]), INFRA],
    logDir: config.logDir,
    quiet,
    only,
  });
  const baseEnv = { ...process.env, ...readEnvFile(config.envFile), ...config.env };
  const state = new Map<string, ServiceState>();
  const promises = new Map<string, Promise<boolean>>();
  const abort = new AbortController();
  let stopping = false;
  let stopPromise: Promise<void> | null = null;
  let infraStarted = false;
  let infraFailed = false;
  let infraChild: ChildProcess | null = null;
  let startupDone = false;
  const busy = new Set<string>();
  let forcing = false;
  let interrupted = false;
  let resolveAllExited!: () => void;
  const allExited = new Promise<void>((resolve) => (resolveAllExited = resolve));

  const set = (name: string, patch: Partial<ServiceState>) =>
    state.set(name, { status: 'waiting', ...state.get(name), ...patch });

  function serviceEnv(name: string): NodeJS.ProcessEnv {
    const svc = service(name);
    return { ...baseEnv, ...containers.localEnv, ...readEnvFile(svc.envFile), ...svc.env };
  }

  const ctx: FleetContext = {
    config,
    plan,
    logger,
    state,
    abort,
    get stopping() {
      return stopping;
    },
    get forcing() {
      return forcing;
    },
    get interrupted() {
      return interrupted;
    },
    set,
    service,
    serviceEnv,
  };
  const containers = createContainers(ctx, localNames, () => checkAllExited());
  const heap = heapWarning(plan.targets.filter((n) => !containers.has(n)).map(service), baseEnv);
  if (heap) logger.system(`${logger.paint(33, '!')} ${heap}`);
  const buildable = (name: string) => service(name).build !== null && !containers.has(name);
  const builds = createBuilds(ctx, { rebuildsExpected: () => watching().some(buildable) });
  const launcher = createLauncher(ctx, {
    externalTimeoutMs,
    onCrash: (name) => autoRestarts.schedule(name),
    onExit: () => checkAllExited(),
  });
  const autoRestarts = createAutoRestarts(ctx, {
    restartDelayMs,
    isBusy: (name) => busy.has(name),
    stopOne: launcher.stopOne,
    startAgain,
    onSettled: () => checkAllExited(),
  });
  const watcher = createWatcher(ctx, {
    intervalMs: watchIntervalMs,
    watched: () => plan.targets.filter((name) => service(name).watch && !containers.has(name)),
    isReady: () => startupDone && !busy.size && !stopping,
    restart: restartChanged,
  });

  const launch = (name: string, signal?: AbortSignal): Promise<boolean> =>
    containers.has(name) ? containers.start(name, signal) : launcher.launch(name, signal);
  const stopOne = (name: string, force: boolean): Promise<void> =>
    containers.has(name) ? containers.stop(name, force) : launcher.stopOne(name, force);

  function ensure(name: string): Promise<boolean> {
    let promise = promises.get(name);
    if (!promise) {
      promise = (async () => {
        if (!plan.targets.includes(name)) return launcher.waitExternal(name);
        const svc = service(name);
        const build = builds.startup.get(name);
        const results = await Promise.all(svc.dependsOn.map(ensure));
        if (stopping) {
          set(name, { status: 'skipped' });
          return false;
        }
        const failed = svc.dependsOn.filter((_, i) => !results[i]);
        if (failed.length) {
          build?.cancel();
          set(name, { status: 'skipped' });
          logger.warn(name, `skipped: dependencies are not ready (${failed.join(', ')})`);
          return false;
        }
        if (build && !(await build.promise)) {
          set(name, { status: 'failed' });
          return false;
        }
        if (stopping) {
          set(name, { status: 'skipped' });
          return false;
        }
        return launch(name);
      })();
      promises.set(name, promise);
    }
    return promise;
  }

  function forceKill(): void {
    if (forcing) return;
    forcing = true;
    for (const st of state.values()) if (st.child && groupAlive(st.child)) killGroup(st.child, 'SIGKILL');
    builds.kill();
  }

  function stop({ force = false, interrupted: alreadyInterrupted = false }: StopOptions = {}): Promise<void> {
    if (stopPromise) {
      if (force) forceKill();
      return stopPromise;
    }
    stopping = true;
    forcing = force;
    interrupted = alreadyInterrupted;
    abort.abort();
    if (infraChild && !interrupted) killGroup(infraChild, 'SIGINT');
    const buildsExited = builds.interrupt(force);
    const inContainers = containers.detach();
    stopPromise = (async () => {
      for (const wave of [...plan.waves].reverse()) {
        await Promise.all(wave.filter((n) => !containers.has(n)).map((name) => launcher.stopOne(name, force)));
      }
      await buildsExited;
      const infraConfig = config.infra;
      if (inContainers.length && (stopInfra || infraConfig?.stopOnExit)) {
        logger.system('stopping the service containers');
        await stopContainers(config.root).catch((err: Error) => logger.system(err.message));
      } else if (inContainers.length) {
        logger.system(`leaving containers running: ${inContainers.join(', ')} (stop them with: devfleet down)`);
      }
      if (infraStarted && infraConfig && (stopInfra || infraConfig.stopOnExit)) {
        logger.info(INFRA, 'docker compose stop');
        const child = spawn('docker', composeArgs(infraConfig, 'stop'), {
          cwd: config.root,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        logger.attach(INFRA, child.stdout);
        logger.attach(INFRA, child.stderr);
        await waitForExit(child);
      } else if (infraStarted) {
        logger.info(INFRA, 'leaving infra containers running (stop them with: devfleet down)');
      }
      await builds.finish(forcing);
      await logger.close();
      resolveAllExited();
    })();
    return stopPromise;
  }

  function checkAllExited(): void {
    if (!startupDone || busy.size || autoRestarts.pending.size) return;
    const states = [...state.values()];
    if (states.some((s) => s.child && isRunning(s.child))) return;
    if (states.some((s) => s.status === 'stopped')) return;
    if (plan.targets.some((n) => containers.has(n) && state.get(n)?.status === 'ready')) return;
    if (watching().length) return;
    resolveAllExited();
  }

  function refuse(names: readonly string[], { adopt = false } = {}): string | null {
    if (stopping) return 'devfleet is shutting down';
    if (!names.length) return 'no services given';
    const unknown = names.filter((n) => !config.services[n]);
    if (unknown.length) return `Unknown service: ${unknown.join(', ')}`;
    const outside = names.filter((n) => !plan.targets.includes(n));
    if (outside.length && !adopt) {
      return (
        `not started by this devfleet up: ${outside.join(', ')} (it only manages ${plan.targets.join(', ')}). ` +
        `Add it with devfleet start ${outside.join(' ')}`
      );
    }
    if (!startupDone) return 'still starting up; try again once every service has finished starting';
    const inUse = names.filter((n) => busy.has(n));
    if (inUse.length) return `already being restarted or stopped: ${inUse.join(', ')}`;
    return null;
  }

  function wavesOf(names: readonly string[]): string[][] {
    return plan.waves.map((wave) => wave.filter((n) => names.includes(n))).filter((wave) => wave.length);
  }

  async function withBusy(
    names: readonly string[],
    action: () => Promise<ActionResult>,
    { adopt = false } = {},
  ): Promise<ActionResult> {
    const error = refuse(names, { adopt });
    if (error) return { ok: false, error };
    for (const name of names) busy.add(name);
    try {
      await Promise.all(
        names.map((name) => {
          const auto = autoRestarts.pending.get(name);
          if (!auto) return;
          logger.info(name, 'cancelling the automatic restart');
          auto.cancel.abort();
          return auto.done;
        }),
      );
      if (stopping) return { ok: false, error: 'devfleet is shutting down' };
      return await action();
    } finally {
      for (const name of names) busy.delete(name);
      checkAllExited();
    }
  }

  function stopServices(names: readonly string[]): Promise<ActionResult> {
    const unique = [...new Set(names)];
    return withBusy(unique, async () => {
      for (const wave of wavesOf(unique).reverse()) {
        await Promise.all(wave.map((name) => stopOne(name, false)));
      }
      return { ok: true };
    });
  }

  async function startAgain(name: string, signal?: AbortSignal): Promise<boolean> {
    if (stopping) return false;
    const notReady = service(name).dependsOn.filter((dep) => {
      const status = state.get(dep)?.status;
      return status !== 'ready' && status !== 'external';
    });
    if (notReady.length) {
      set(name, { status: 'skipped' });
      logger.warn(name, `not started: dependencies are not ready (${notReady.join(', ')})`);
      return false;
    }
    return launch(name, signal);
  }

  async function buildAll(names: readonly string[], { startup = false } = {}): Promise<string[]> {
    const toBuild = wavesOf(names.filter(buildable)).flat();
    const results = await Promise.all(toBuild.map((name) => builds.run(name, { startup })));
    return toBuild.filter((_, i) => !results[i]);
  }

  async function startWaves(groups: readonly string[][], signal?: AbortSignal): Promise<string[]> {
    const failed: string[] = [];
    for (const wave of groups) {
      await Promise.all(
        wave.map(async (name) => {
          if (!signal?.aborted && (await startAgain(name, signal))) {
            set(name, { attempts: 0 });
            return;
          }
          failed.push(name);
          if (signal?.aborted && !stopping) set(name, { status: 'failed' });
        }),
      );
    }
    return failed;
  }

  function outcome(buildFailed: readonly string[], failed: readonly string[]): ActionResult {
    if (stopping) return { ok: false, error: 'devfleet is shutting down' };
    const problems = [
      ...(buildFailed.length ? [`build failed: ${buildFailed.join(', ')}`] : []),
      ...(failed.length ? [`not ready: ${failed.join(', ')}`] : []),
    ];
    return problems.length ? { ok: false, error: problems.join('; ') } : { ok: true };
  }

  function restart(names: readonly string[], { build = true, signal }: RestartOptions = {}): Promise<ActionResult> {
    const unique = [...new Set(names)];
    return withBusy(unique, async () => {
      const buildFailed = build ? await buildAll(unique) : [];
      if (stopping || signal?.aborted) return outcome(buildFailed, []);
      for (const name of buildFailed) {
        logger.warn(name, hasProcess(name) ? 'not restarting: the build failed, so the running process is kept' : 'not restarting: the build failed');
      }
      const unchecked = signal ? buildFailed.filter((n) => state.get(n)?.status === 'failed' && hasProcess(n)) : [];
      const groups = wavesOf(unique.filter((n) => !buildFailed.includes(n)));
      for (const wave of [...groups].reverse()) {
        await Promise.all(wave.map((name) => stopOne(name, false)));
      }
      const [failed] = await Promise.all([
        startWaves(groups, signal),
        ...unchecked.map(async (name) => {
          set(name, { status: 'starting' });
          if (!(await launcher.awaitReady(name, signal)) && signal?.aborted && !stopping) set(name, { status: 'failed' });
        }),
      ]);
      return outcome(buildFailed, failed);
    });
  }

  function watching(): string[] {
    if (!watch || infraFailed) return [];
    return plan.targets.filter((name) => service(name).watch && !containers.has(name) && state.get(name)?.status !== 'external');
  }

  function startable(): string[] {
    let names = plan.targets.filter((name) => state.get(name)?.status === 'skipped');
    for (;;) {
      const next = names.filter((name) => service(name).dependsOn.every((dep) => isUp(dep) || names.includes(dep)));
      if (next.length === names.length) return next;
      names = next;
    }
  }

  async function restartChanged(names: readonly string[], signal: AbortSignal): Promise<ActionResult> {
    const result = await restart(names, { signal });
    const waiting = signal.aborted ? [] : startable();
    return waiting.length ? start(waiting, { build: buildFirst }) : result;
  }

  function hasProcess(name: string): boolean {
    const child = state.get(name)?.child;
    return child !== undefined && isRunning(child);
  }

  function isUp(name: string): boolean {
    const status = state.get(name)?.status;
    return status === 'ready' || status === 'external';
  }

  function adopt(names: readonly string[]): void {
    const added = names.filter((n) => !plan.targets.includes(n));
    if (!added.length) return;
    const all = new Set([...plan.targets, ...added]);
    plan.targets = Object.keys(config.services).filter((n) => all.has(n));
    plan.waves = waves(config.services, plan.targets);
    plan.external = [...new Set(plan.targets.flatMap((n) => service(n).dependsOn))].filter((d) => !all.has(d));
  }

  function start(names: readonly string[], { build = true }: StartOptions = {}): Promise<ActionResult> {
    const unique = [...new Set(names)];
    return withBusy(
      unique,
      async () => {
        adopt(unique);
        for (const name of unique.filter(isUp)) logger.info(name, 'already running');
        const toStart = unique.filter((n) => !isUp(n));
        for (const name of toStart) set(name, { status: 'waiting' });
        if (containers.needed && !(await containers.release(toStart))) return { ok: false, error: 'could not stop the containers of these services' };
        const outside = [...new Set(toStart.flatMap((n) => service(n).dependsOn))].filter(
          (dep) => !plan.targets.includes(dep) && !isUp(dep),
        );
        await Promise.all(outside.map((dep) => launcher.waitExternal(dep, 0)));
        const buildFailed = build ? await buildAll(toStart, { startup: true }) : [];
        if (stopping) return outcome(buildFailed, []);
        for (const name of buildFailed) set(name, { status: 'failed' });
        return outcome(buildFailed, await startWaves(wavesOf(toStart.filter((n) => !buildFailed.includes(n)))));
      },
      { adopt: true },
    );
  }

  function summarize(): SummaryRow[] {
    return plan.targets.map((name) => {
      const st = state.get(name);
      return {
        name,
        status: st?.status ?? 'skipped',
        port: service(name).port,
        pid: st?.child && isRunning(st.child) ? (st.pid ?? null) : null,
        readySeconds: st?.readySeconds ?? null,
        logFile: logger.logFile(name),
        restarts: st?.restarts ?? 0,
        ...(containers.has(name) && st?.status !== 'external' ? { container: service(name).container! } : {}),
      };
    });
  }

  if (watch) void watcher.run();
  const ready = (async () => {
    for (const name of plan.targets) set(name, { status: 'waiting' });
    const prepared = !containers.needed || (await containers.prepare(plan.targets));
    if (prepared && buildFirst && !stopping) for (const name of plan.waves.flat()) if (buildable(name)) builds.begin(name);
    const infraReady =
      prepared &&
      !stopping &&
      (!infra ||
        (await startInfra(ctx, {
          onChild: (child) => (infraChild = child),
          onStarted: () => (infraStarted = true),
        })));
    if (infraReady) {
      await Promise.all(plan.targets.map(ensure));
    } else {
      infraFailed = true;
      for (const { cancel } of builds.startup.values()) cancel();
      for (const name of plan.targets) set(name, { status: 'skipped' });
    }
    startupDone = true;
    checkAllExited();
    return summarize();
  })();

  return { plan, state, logger, ready, allExited, summarize, watching, restart, start, stopServices, stop };
}

