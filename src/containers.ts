import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { resolveTargets } from './graph.ts';
import { checkOnce, describeHealth, sleep } from './health.ts';
import { parseComposePs, type ContainerState } from './infra.ts';
import { isPortOpen, isPortServing } from './ports.ts';
import { waitForExit } from './process.ts';
import { reuseRunning } from './services.ts';
import { COMPOSE_FILES, isRecord, type Config, type RawRecord, type Service } from './types.ts';
import type { FleetContext } from './fleet-types.ts';

export const HOST_ALIAS = 'devfleet-host.localhost';
const ROOT_LABEL = 'devfleet.root';
const SERVICE_LABEL = 'com.docker.compose.service';

export const overrideFile = (root: string): string => path.join(root, '.devfleet', 'compose.containers.json');

function rootLabel(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return root;
  }
}

export const containerHost = (container: string): string => `${container.toLowerCase().replace(/[^a-z0-9.-]+/g, '-')}.localhost`;

export function composeFilesOf(config: Pick<Config, 'root' | 'infra'>): string[] {
  if (config.infra) return config.infra.composeFiles;
  const found = COMPOSE_FILES.find((f) => fs.existsSync(path.join(config.root, f)));
  return [path.join(config.root, found ?? COMPOSE_FILES[0])];
}

export function resolveLocal(config: Config, targets: readonly string[], names: readonly string[]): Set<string> {
  if (!Object.values(config.services).some((s) => s.container)) {
    throw new Error('--local needs services that can run in a container. Add container: <Compose service name> to them, or run devfleet init again.');
  }
  const local = resolveTargets(config, names, { withDeps: false });
  const outside = local.filter((n) => !targets.includes(n));
  if (outside.length) throw new Error(`--local: not among the services to start: ${outside.join(', ')}`);
  return new Set(local);
}

export const runsInContainer = (svc: Service, local: ReadonlySet<string> | null): boolean =>
  local !== null && svc.container !== null && !local.has(svc.name);

interface PublishedPort {
  target: number;
  published: number;
}

function publishedPorts(service: RawRecord): PublishedPort[] {
  return (Array.isArray(service.ports) ? service.ports : [])
    .filter(isRecord)
    .map((p) => ({ target: Number(p.target), published: Number(p.published) }));
}

function mentions(service: RawRecord, name: string): boolean {
  if (isRecord(service.depends_on) && name in service.depends_on) return true;
  const text = JSON.stringify([service.environment, service.command, service.entrypoint]);
  return new RegExp(`(?<![\\w.-])${name.replace(/[.]/g, '\\.')}(?![\\w.-])`).test(text);
}

export interface Override {
  file: { services: Record<string, RawRecord> };
  localEnv: Record<string, string>;
  warnings: [service: string, text: string][];
}

export function buildOverride(config: Config, compose: unknown, local: ReadonlySet<string>): Override {
  const defined = isRecord(compose) && isRecord(compose.services) ? compose.services : {};
  const withContainer = Object.values(config.services).filter((s) => s.container);
  const inContainers = withContainer.filter((s) => runsInContainer(s, local));
  const missing = inContainers.filter((s) => !isRecord(defined[s.container!]));
  if (missing.length) {
    throw new Error(`not in the Compose file: ${missing.map((s) => `${s.container} (container of ${s.name})`).join(', ')}`);
  }
  const localContainers = withContainer.filter((s) => local.has(s.name)).map((s) => s.container!);
  const usesEureka = /eureka/i.test(JSON.stringify(Object.entries(defined).map(([name, s]) => [name, isRecord(s) ? s.environment : null])));
  const eurekaEnv = (hostname: string): Record<string, string> =>
    usesEureka ? { EUREKA_INSTANCE_HOSTNAME: hostname, EUREKA_INSTANCE_PREFER_IP_ADDRESS: 'false' } : {};
  const services: Record<string, RawRecord> = {};
  const warnings: Override['warnings'] = [];

  for (const svc of inContainers) {
    const base = defined[svc.container!] as RawRecord;
    const override: RawRecord = {
      labels: { [ROOT_LABEL]: rootLabel(config.root) },
      environment: eurekaEnv(containerHost(svc.container!)),
    };
    const ports = publishedPorts(base);
    const target = ports.find((p) => p.published === svc.port)?.target;
    if (svc.port && !target) {
      const targets = new Set(ports.map((p) => p.target));
      override.ports = [`127.0.0.1:${svc.port}:${targets.size === 1 ? [...targets][0] : svc.port}`];
    } else if (target && target !== svc.port) {
      warnings.push([svc.name, `its container listens on ${target} but is published on ${svc.port}, so addresses from Eureka work only between containers`]);
    }
    if (!base.network_mode) {
      const networks = isRecord(base.networks) && Object.keys(base.networks).length ? Object.keys(base.networks) : ['default'];
      override.networks = Object.fromEntries(networks.map((n) => [n, { aliases: [containerHost(svc.container!)] }]));
      override.extra_hosts = [HOST_ALIAS, ...localContainers.filter((name) => mentions(base, name))].map((host) => `${host}:host-gateway`);
    }
    services[svc.container!] = override;
  }
  return { file: { services }, localEnv: eurekaEnv(HOST_ALIAS), warnings };
}

interface DockerResult {
  ok: boolean;
  stdout: string;
  error: string;
}

function docker(args: readonly string[], cwd: string): Promise<DockerResult> {
  return new Promise((resolve) => {
    execFile('docker', args, { cwd, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout, error: err ? stderr.trim() || err.message : '' }),
    );
  });
}

export async function stopContainers(root: string, only?: readonly string[], onStop?: (names: string[]) => void): Promise<string[]> {
  if (!fs.existsSync(overrideFile(root)) || only?.length === 0) return [];
  const list = await docker(['ps', '--filter', `label=${ROOT_LABEL}=${rootLabel(root)}`, '--format', `{{.ID}}\t{{.Label "${SERVICE_LABEL}"}}`], root);
  const running = list.stdout
    .split('\n')
    .map((line) => line.trim().split('\t'))
    .flatMap(([id, name]) => (id && name && (!only || only.includes(name)) ? [{ id, name }] : []));
  if (!running.length) return [];
  const names = running.map((c) => c.name);
  onStop?.(names);
  const result = await docker(['stop', ...running.map((c) => c.id)], root);
  if (!result.ok) throw new Error(`could not stop the containers ${names.join(', ')}: ${result.error}`);
  return names;
}

export interface Containers {
  has(name: string): boolean;
  readonly needed: boolean;
  readonly localEnv: Record<string, string>;
  prepare(names: readonly string[]): Promise<boolean>;
  release(names: readonly string[]): Promise<boolean>;
  start(name: string, signal?: AbortSignal): Promise<boolean>;
  stop(name: string, force: boolean): Promise<void>;
  detach(): string[];
}

export function createContainers(ctx: FleetContext, local: ReadonlySet<string> | null, onExit: () => void): Containers {
  const { root } = ctx.config;
  const files = [...composeFilesOf(ctx.config), overrideFile(root)].flatMap((f) => ['-f', f]);
  const compose = (...args: string[]) => ['compose', ...files, ...args];
  const followers = new Map<string, ChildProcess>();
  let localEnv: Record<string, string> = {};
  let queue: Promise<unknown> = Promise.resolve();

  const has = (name: string): boolean => runsInContainer(ctx.service(name), local);

  async function read(container: string): Promise<ContainerState | undefined> {
    const result = await docker(compose('ps', '--all', '--format', 'json', container), root);
    if (!result.ok) throw new Error(result.error);
    return parseComposePs(result.stdout).find((c) => c.service === container);
  }

  async function prepare(names: readonly string[]): Promise<boolean> {
    if (local) {
      try {
        const rendered = await docker(['compose', ...composeFilesOf(ctx.config).flatMap((f) => ['-f', f]), 'config', '--format', 'json'], root);
        if (!rendered.ok) throw new Error(rendered.error);
        const override = buildOverride(ctx.config, JSON.parse(rendered.stdout), local);
        localEnv = override.localEnv;
        for (const [name, text] of override.warnings) ctx.logger.warn(name, text);
        fs.mkdirSync(path.dirname(overrideFile(root)), { recursive: true });
        fs.writeFileSync(overrideFile(root), `${JSON.stringify(override.file, null, 2)}\n`);
      } catch (err) {
        ctx.logger.system(`${ctx.logger.paint(31, '✖')} could not prepare the containers: ${(err as Error).message}`);
        return false;
      }
    }
    return release(names);
  }

  async function release(names: readonly string[]): Promise<boolean> {
    const containers = names.filter((n) => !has(n)).flatMap((n) => ctx.service(n).container ?? []);
    try {
      await stopContainers(root, containers, (running) =>
        ctx.logger.system(`stopping ${running.join(', ')}: left in containers by an earlier devfleet up --local, but run from source now`),
      );
      return true;
    } catch (err) {
      ctx.logger.system(`${ctx.logger.paint(31, '✖')} ${(err as Error).message}`);
      return false;
    }
  }

  function inTurn<T>(action: () => Promise<T>): Promise<T> {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  }

  async function bringUp(name: string, container: string, signal: AbortSignal): Promise<number> {
    if (signal.aborted) return -1;
    const child = spawn('docker', compose('up', '-d', '--no-deps', container), { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    ctx.logger.attach(name, child.stdout);
    ctx.logger.attach(name, child.stderr);
    const onAbort = () => child.kill('SIGINT');
    signal.addEventListener('abort', onAbort, { once: true });
    const code = await waitForExit(child);
    signal.removeEventListener('abort', onAbort);
    return code;
  }

  function follow(name: string, container: string, since: number): void {
    unfollow(name);
    const args = compose('logs', '-f', '--no-log-prefix', '--since', new Date(since).toISOString(), container);
    const child = spawn('docker', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    ctx.logger.attach(name, child.stdout);
    ctx.logger.attach(name, child.stderr);
    followers.set(name, child);
    void waitForExit(child).then(async () => {
      if (followers.get(name) !== child || ctx.stopping) return;
      let state = await read(container).catch(() => undefined);
      while (state?.state === 'restarting' && followers.get(name) === child && !ctx.stopping) {
        await sleep(500, ctx.abort.signal);
        state = await read(container).catch(() => undefined);
      }
      if (followers.get(name) !== child || ctx.stopping) return;
      if (state?.state === 'running') return follow(name, container, Date.now());
      followers.delete(name);
      if (ctx.state.get(name)?.status !== 'ready') return;
      ctx.set(name, { status: 'crashed' });
      ctx.logger.error(name, `container stopped${state ? ` (code ${state.exitCode})` : ''}`);
      ctx.logger.dumpTail(name);
      onExit();
    });
  }

  function unfollow(name: string): void {
    const child = followers.get(name);
    followers.delete(name);
    child?.kill();
  }

  async function serving(svc: Service, state: ContainerState): Promise<boolean> {
    if (svc.health.type === 'http') return checkOnce(svc.health);
    if (state.health) return state.health === 'healthy';
    return svc.health.type === 'none' || isPortServing(svc.health.port);
  }

  async function waitServing(svc: Service, signal: AbortSignal): Promise<string | null> {
    const deadline = Date.now() + svc.health.timeout * 1000;
    for (;;) {
      if (signal.aborted) return null;
      const state = await read(svc.container!);
      if (!state) return 'its container is gone';
      if (state.state === 'exited' || state.state === 'dead') return `container exited before becoming ready (code ${state.exitCode})`;
      if (state.state === 'running' && (await serving(svc, state))) return '';
      if (Date.now() >= deadline) return `not ready after ${svc.health.timeout}s (${describeHealth(svc.health)}). Leaving the container running.`;
      await sleep(svc.health.interval * 1000, signal);
    }
  }

  async function start(name: string, signal: AbortSignal = ctx.abort.signal): Promise<boolean> {
    const svc = ctx.service(name);
    const container = svc.container!;
    const fail = (text: string): boolean => {
      ctx.set(name, { status: 'failed' });
      ctx.logger.error(name, text);
      ctx.logger.dumpTail(name);
      return false;
    };
    try {
      if (svc.port && (await isPortOpen(svc.port)) && (await read(container))?.state !== 'running') {
        const reused = await reuseRunning(ctx, name);
        if (reused !== null) return reused;
      }
      const startedAt = Date.now();
      ctx.set(name, { status: 'starting', startedAt, readySeconds: undefined });
      ctx.logger.info(name, `starting container: ${container}`);
      const code = await inTurn(() => bringUp(name, container, signal));
      if (signal.aborted) return false;
      if (code !== 0) return fail('docker compose up failed. Check that Docker is running and the image can be built.');
      follow(name, container, startedAt - 2000);
      const problem = await waitServing(svc, signal);
      if (problem === null) return false;
      if (problem) return fail(problem);
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      ctx.set(name, { status: 'ready', readySeconds: seconds, readyAt: Date.now() });
      ctx.logger.ok(name, `ready in ${seconds}s in a container${svc.port ? ` · http://127.0.0.1:${svc.port}` : ''}`);
      return true;
    } catch (err) {
      return fail(`could not run its container: ${(err as Error).message}`);
    }
  }

  async function stop(name: string, force: boolean): Promise<void> {
    const status = ctx.state.get(name)?.status;
    if (!status || status === 'external' || status === 'waiting') return;
    ctx.set(name, { status: 'stopping' });
    ctx.logger.info(name, 'stopping its container…');
    const result = await docker(compose('stop', ...(force ? ['-t', '0'] : []), ctx.service(name).container!), root);
    if (!result.ok) ctx.logger.error(name, `could not stop its container: ${result.error}`);
    unfollow(name);
    ctx.set(name, { status: 'stopped' });
  }

  return {
    has,
    needed: local !== null || fs.existsSync(overrideFile(root)),
    get localEnv() {
      return localEnv;
    },
    prepare,
    release,
    start,
    stop,
    detach() {
      const running = Object.keys(ctx.config.services).filter((name) => followers.has(name) || (has(name) && ctx.state.get(name)?.status === 'starting'));
      for (const name of running) unfollow(name);
      return running;
    },
  };
}
