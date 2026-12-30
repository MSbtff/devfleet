import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isPortOpen, findListeners, describeListeners } from './ports.ts';
import { checkOnce, describeHealth, sleep, waitHealthy } from './health.ts';
import { displayPath } from './format.ts';
import { findJar, isOpenJ9, javaCommand, javaPath, openJ9Options } from './java.ts';
import { IS_WIN, groupAlive, isRunning, killGroup, killPid, shellCommand, waitGroupExit, waitPortClosed } from './process.ts';
import type { ExitInfo, FleetContext } from './fleet-types.ts';

export interface LauncherOptions {
  externalTimeoutMs: number;
  onCrash(name: string): void;
  onExit(): void;
}

export interface Launcher {
  launch(name: string, signal?: AbortSignal): Promise<boolean>;
  awaitReady(name: string, signal?: AbortSignal): Promise<boolean>;
  stopOne(name: string, force: boolean): Promise<void>;
  waitExternal(name: string, timeoutMs?: number): Promise<boolean>;
}

export async function reuseRunning(ctx: FleetContext, name: string): Promise<boolean | null> {
  const svc = ctx.service(name);
  if (!svc.port || !(await isPortOpen(svc.port))) return null;
  const who = describeListeners(await findListeners(svc.port));
  if (await checkOnce(svc.health)) {
    ctx.set(name, { status: 'external' });
    ctx.logger.warn(name, `already running on port ${svc.port}; reusing it (${who})`);
    return true;
  }
  ctx.set(name, { status: 'failed' });
  ctx.logger.error(name, `port ${svc.port} is in use by another process (${who}). Stop it and try again.`);
  return false;
}

async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fs.renameSync(from, to);
    } catch (err) {
      if (!IS_WIN || attempt === 20) throw err;
      await sleep(100);
    }
  }
}

export function createLauncher(ctx: FleetContext, { externalTimeoutMs, onCrash, onExit }: LauncherOptions): Launcher {
  let openJ9Noted = false;

  async function waitExternal(name: string, timeoutMs = externalTimeoutMs): Promise<boolean> {
    const svc = ctx.service(name);
    if (svc.health.type === 'none') {
      ctx.logger.warn(name, 'not started in this run and has no health check; assuming it is running');
      ctx.set(name, { status: 'external' });
      return true;
    }
    ctx.logger.info(name, `checking that it is already running (${describeHealth(svc.health)})`);
    const result = await waitHealthy(svc.health, { signal: ctx.abort.signal, timeoutMs });
    if (result === 'healthy') {
      ctx.set(name, { status: 'external' });
      ctx.logger.ok(name, 'already running');
      return true;
    }
    ctx.set(name, { status: 'failed' });
    if (result !== 'aborted') {
      ctx.logger.error(name, 'is not running. Start it first, or run without --no-deps.');
    }
    return false;
  }

  async function launch(name: string, signal: AbortSignal = ctx.abort.signal): Promise<boolean> {
    const svc = ctx.service(name);

    const reused = await reuseRunning(ctx, name);
    if (reused !== null) return reused;
    if (!fs.existsSync(svc.dir)) {
      ctx.set(name, { status: 'failed' });
      ctx.logger.error(name, `directory not found: ${svc.dir}`);
      return false;
    }

    let env: NodeJS.ProcessEnv;
    try {
      env = ctx.serviceEnv(name);
    } catch (err) {
      ctx.set(name, { status: 'failed' });
      ctx.logger.error(name, (err as Error).message);
      return false;
    }

    let cmd = svc.cmd;
    if (svc.jar) {
      const jar = findJar(svc.dir, svc.jar);
      if (!jar) {
        ctx.set(name, { status: 'failed' });
        const hint = svc.build ? '' : ' Build it first, or add a build command.';
        ctx.logger.error(name, `no jar matches ${svc.jar} in ${displayPath(ctx.config.root, svc.dir)}.${hint}`);
        return false;
      }
      const runJar = path.join(ctx.config.root, '.devfleet', 'jars', `${name}.jar`);
      try {
        fs.mkdirSync(path.dirname(runJar), { recursive: true });
        fs.rmSync(`${runJar}.tmp`, { force: true });
        fs.copyFileSync(jar, `${runJar}.tmp`, fs.constants.COPYFILE_FICLONE);
        await replaceFile(`${runJar}.tmp`, runJar);
      } catch (err) {
        ctx.set(name, { status: 'failed' });
        ctx.logger.error(name, `could not copy ${displayPath(ctx.config.root, jar)}: ${(err as Error).message}`);
        return false;
      }
      let extra: string[] = [];
      if (await isOpenJ9(javaPath(env), env)) {
        extra = openJ9Options(svc.javaOpts, path.join(ctx.config.root, '.devfleet', 'j9cache'));
        if (extra.length && !openJ9Noted) {
          openJ9Noted = true;
          const added = extra.map((o) => (o.startsWith('-Xshareclasses') ? '-Xshareclasses (one class cache in .devfleet/j9cache for all services)' : o));
          ctx.logger.system(`OpenJ9: added ${added.join(' and ')}; set your own in java_opts to change them`);
        }
      }
      cmd = javaCommand(env, svc.javaOpts, runJar, extra);
      ctx.logger.info(name, `running ${displayPath(ctx.config.root, jar)} as ${displayPath(ctx.config.root, runJar)}`);
    }

    if (ctx.stopping) {
      ctx.set(name, { status: 'skipped' });
      return false;
    }
    if (signal.aborted) return false;
    ctx.logger.info(name, `starting: ${cmd}  (${displayPath(ctx.config.root, svc.dir)})`);
    const child = spawn(shellCommand(cmd, svc.dir), {
      cwd: svc.dir,
      env,
      shell: true,
      detached: !IS_WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    ctx.logger.attach(name, child.stdout);
    ctx.logger.attach(name, child.stderr);
    const exited = new Promise<ExitInfo>((resolve) => {
      child.once('error', (err) => {
        ctx.logger.error(name, `failed to start: ${err.message}`);
        resolve({ code: -1, signal: null });
      });
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const startedAt = Date.now();
    ctx.set(name, { status: 'starting', child, pid: child.pid, exited, startedAt, readySeconds: undefined });

    void exited.then(({ code, signal }) => {
      if (ctx.stopping) return;
      if (ctx.state.get(name)?.child === child && ctx.state.get(name)?.status === 'ready') {
        ctx.set(name, { status: 'crashed' });
        ctx.logger.error(name, `exited (${signal ?? `code ${code}`})`);
        ctx.logger.dumpTail(name);
        if (svc.restart === 'on-failure') onCrash(name);
      }
      onExit();
    });

    return awaitReady(name, signal);
  }

  async function awaitReady(name: string, signal: AbortSignal = ctx.abort.signal): Promise<boolean> {
    const svc = ctx.service(name);
    const { child, exited, startedAt } = ctx.state.get(name) ?? {};
    if (!child || !exited || !startedAt) return false;
    const result = await waitHealthy(svc.health, { signal, alive: () => isRunning(child) });
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (result === 'healthy') {
      ctx.set(name, { status: 'ready', readySeconds: seconds, readyAt: Date.now() });
      const address = svc.port ? ` · http://127.0.0.1:${svc.port}` : '';
      ctx.logger.ok(name, `ready in ${seconds}s${address}`);
      return true;
    }
    if (result === 'aborted') return false;
    ctx.set(name, { status: 'failed' });
    if (result === 'exited') {
      const { code, signal } = await exited;
      ctx.logger.error(name, `exited before becoming ready (${signal ?? `code ${code}`})`);
    } else {
      ctx.logger.error(
        name,
        `not ready after ${svc.health.timeout}s (${describeHealth(svc.health)}). Leaving the process running.`,
      );
    }
    ctx.logger.dumpTail(name);
    return false;
  }

  async function stopOne(name: string, force: boolean): Promise<void> {
    const st = ctx.state.get(name);
    if (!st?.child || !st.exited) return;
    const svc = ctx.service(name);
    const { child } = st;
    ctx.set(name, { status: 'stopping' });
    if (groupAlive(child)) {
      if (force) {
        killGroup(child, 'SIGKILL');
      } else {
        ctx.logger.info(name, 'stopping…');
        if (!ctx.interrupted) killGroup(child, 'SIGINT');
        if (!(await waitGroupExit(child, svc.stopTimeout * 1000))) {
          killGroup(child, 'SIGTERM');
          if (!(await waitGroupExit(child, 5000))) killGroup(child, 'SIGKILL');
        }
      }
      await waitGroupExit(child, 3000);
    }
    if (svc.port && (await isPortOpen(svc.port))) {
      const listeners = await findListeners(svc.port);
      for (const l of listeners) {
        ctx.logger.info(name, `stopping PID ${l.pid} (${l.command}) left on port ${svc.port} (e.g. a JVM forked by the Gradle daemon)`);
        killPid(l.pid, force || ctx.forcing ? 'SIGKILL' : 'SIGTERM');
      }
      if (!(force || ctx.forcing) && listeners.length && !(await waitPortClosed(svc.port, 10_000))) {
        for (const l of listeners) killPid(l.pid, 'SIGKILL');
      }
    }
    ctx.set(name, { status: 'stopped', child: undefined, pid: undefined, exited: undefined });
  }

  return { launch, awaitReady, stopOne, waitExternal };
}
