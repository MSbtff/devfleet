#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { findConfig, loadConfig, CONFIG_NAMES } from './config.ts';
import { startFleet, planUp, type Plan, type StopOptions } from './runner.ts';
import { formatSummary, formatTable, displayPath, statusLabel } from './format.ts';
import { describeCommand } from './java.ts';
import { controlPath, serveControl, sendControl, UnsafeControlDirError } from './control.ts';
import { resolveTargets } from './graph.ts';
import { composeArgs } from './infra.ts';
import { resolveLocal, runsInContainer, stopContainers } from './containers.ts';
import { detectProject, renderConfig } from './init.ts';
import { isPortOpen, findListeners, describeListeners } from './ports.ts';
import { checkOnce, describeHealth } from './health.ts';
import { IS_WIN } from './process.ts';
import { tail } from './tail.ts';
import type { Config } from './types.ts';
import { parseArgs, unknownFlags, type Args } from './args.ts';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

const HELP = `devfleet ${version} — start local microservices in dependency order

Usage
  devfleet init [--jar]          analyze the project and create a devfleet.yaml draft
                                 (--jar: build the Spring Boot jars and run them with java -jar)
  devfleet up [name...]          start services (or groups) in dependency order
  devfleet status                show each service's port and health
  devfleet start <name...>       add services (and their dependencies) to the running \`devfleet up\`
                                 (--no-deps: only check that dependencies are running; --no-build)
  devfleet restart <name...>     rebuild and restart services in the running \`devfleet up\`
                                 (--no-build: restart without rebuilding)
  devfleet stop <name...>        stop services in the running \`devfleet up\`
  devfleet logs <name> [-f]      show a service's log file
  devfleet down                  stop the running \`devfleet up\`, the infra containers, and the
                                 service containers left by \`up --local\`

Options for up
  --no-deps        don't start dependencies; only check that they are running
  --no-infra       leave Docker Compose infrastructure alone
  --down           also stop the infra and service containers on exit
  --no-build       skip the services' build commands and run what was built last time
  --local a,b      run only these services (or groups) from source, and the others that have a
                   container setting as Docker Compose containers
  -w, --watch      rebuild and restart a service when its source files change
  --only a,b       show only these services' logs on screen (files get everything)
  -q, --quiet      show only status messages on screen
  --dry-run        print the start plan without running anything

Common options
  -c, --config <file>   config file (default: search for ${CONFIG_NAMES[0]} from the current folder upwards)
  -h, --help / -v, --version
`;

function fail(message: string): never {
  process.stderr.write(`devfleet: ${message}\n`);
  process.exit(1);
}

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

function requireConfig(opts: Args): Config {
  const configPath = str(opts.config);
  const file = configPath ? path.resolve(configPath) : findConfig();
  if (!file || !fs.existsSync(file)) {
    fail(`${CONFIG_NAMES[0]} not found. Run \`devfleet init\` in the project root first.`);
  }
  const config = loadConfig(file);
  if (config.errors.length) fail(`Invalid config (${file})\n  - ${config.errors.join('\n  - ')}`);
  return config;
}

function cmdInit(opts: Args): void {
  const root = process.cwd();
  const target = path.join(root, CONFIG_NAMES[0]);
  const project = detectProject(root, { jar: Boolean(opts.jar) });
  const text = renderConfig(project);
  if (opts.print) {
    process.stdout.write(text);
    return;
  }
  if (fs.existsSync(target) && !opts.force) fail(`${CONFIG_NAMES[0]} already exists. Use --force to overwrite it.`);
  fs.writeFileSync(target, text);
  console.log(`Created ${CONFIG_NAMES[0]}.`);
  for (const stack of new Set(project.apps.map((a) => a.stack))) {
    const names = project.apps.filter((a) => a.stack === stack).map((a) => a.name);
    console.log(`  ${stack.label} (${names.length}): ${names.join(', ')}`);
  }
  if (!project.apps.length) console.log('  No Spring Boot, Node, or Python services were found.');
  for (const app of project.apps.filter((a) => a.roles.length)) {
    console.log(`  ${app.roles.join(', ')} server: ${app.name} (apps that use it start after it)`);
  }
  if (project.infra.length) console.log(`  Infra (${project.composeFile}): ${project.infra.join(', ')}`);
  for (const warning of project.warnings) console.log(`  ! ${warning}`);
  console.log('Review it, then run `devfleet up`. Logs are written to .devfleet/logs, so add it to .gitignore.');
}

function printPlan(config: Config, plan: Plan, opts: Args, localNames: readonly string[] | null): void {
  const local = localNames && resolveLocal(config, plan.targets, localNames);
  const rel = (p: string) => displayPath(config.root, p);
  if (opts.infra !== false && config.infra?.services.length) {
    const args = composeArgs(config.infra, 'up', ['-d']).map((a) => (path.isAbsolute(a) ? rel(a) : a));
    console.log(`infra: docker ${args.join(' ')}`);
  }
  if (plan.external.length) console.log(`Must already be running: ${plan.external.join(', ')}`);
  plan.waves.forEach((wave, i) => {
    console.log(`Wave ${i + 1} (started together)`);
    for (const name of wave) {
      const svc = config.services[name]!;
      const deps = svc.dependsOn.length ? ` ← ${svc.dependsOn.join(', ')}` : '';
      console.log(`  ${name}${deps}`);
      if (runsInContainer(svc, local)) {
        console.log(`    container: ${svc.container}`);
        console.log(`    ready when: ${describeHealth(svc.health)}`);
        continue;
      }
      if (svc.build && opts.build !== false) console.log(`    build: ${svc.build.cmd}  @ ${rel(svc.build.dir)}`);
      console.log(`    ${describeCommand(svc)}  @ ${rel(svc.dir)}`);
      console.log(`    ready when: ${describeHealth(svc.health)}`);
      if (opts.watch && svc.watch) {
        const paths = svc.watch.explicit ? svc.watch.paths : svc.watch.paths.filter((p) => fs.existsSync(p));
        console.log(`    watch: ${paths.map(rel).join(', ') || 'nothing found; set watch to the folders with its source'}`);
      }
    }
  });
}

async function cmdUp(opts: Args): Promise<void> {
  const config = requireConfig(opts);
  const list = (value: unknown) => str(value)?.split(',').map((s) => s.trim()).filter(Boolean) ?? null;
  const runOpts = {
    deps: opts.deps !== false,
    infra: opts.infra !== false,
    stopInfra: Boolean(opts.down),
    quiet: Boolean(opts.quiet),
    only: list(opts.only),
    local: list(opts.local),
    build: opts.build !== false,
    watch: Boolean(opts.watch),
  };
  if (opts['dry-run']) {
    try {
      printPlan(config, planUp(config, opts._, runOpts), opts, runOpts.local);
    } catch (err) {
      fail((err as Error).message);
    }
    return;
  }

  let fleet: ReturnType<typeof startFleet>;
  try {
    fleet = startFleet(config, opts._, runOpts);
  } catch (err) {
    fail((err as Error).message);
  }
  const { logger } = fleet;
  let signals = 0;
  let remoteShutdown = false;
  const shutdown = async (code: number, options?: StopOptions) => {
    await fleet.stop(options);
    process.exit(code);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    signals += 1;
    if (signals === 1) {
      logger.system('Shutting down… (press Ctrl+C again to force)');
      void shutdown(130, { interrupted: IS_WIN && signal === 'SIGINT' });
    } else {
      void fleet.stop({ force: true }).then(() => process.exit(130));
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const control = await serveControl(controlPath(config), async (request, reply) => {
    if (request.cmd === 'status') {
      return reply.done({ ok: true, pid: process.pid, rows: fleet.summarize() });
    }
    if (request.cmd === 'shutdown') {
      if (!signals && !remoteShutdown) logger.system('Shutting down (requested by devfleet down)…');
      remoteShutdown = true;
      const unsubscribe = logger.subscribe(reply.log);
      await fleet.stop();
      unsubscribe();
      await reply.done({ ok: true, pid: process.pid });
      process.exit(0);
    }
    logger.system(`${request.cmd} requested from another terminal: ${request.names.join(', ')}`);
    const unsubscribe = logger.subscribe(reply.log);
    const result =
      request.cmd === 'restart'
        ? await fleet.restart(request.names, { build: request.build !== false })
        : request.cmd === 'start'
          ? await fleet.start(request.names, { build: request.build !== false })
          : await fleet.stopServices(request.names);
    unsubscribe();
    if (result.error) logger.system(`${request.cmd} failed: ${result.error}`);
    return reply.done({ ...result, pid: process.pid, rows: fleet.summarize() });
  }).catch((err: Error) => {
    const reason = err instanceof UnsafeControlDirError ? err.message : `Could not open the control socket (${err.message}).`;
    logger.system(`${reason} \`devfleet restart\`, \`stop\`, and \`down\` cannot reach this run.`);
    return undefined;
  });
  if (control === null) {
    logger.system('Another devfleet up is already running for this config; `devfleet restart` and `stop` will talk to that one.');
  }

  const rows = await fleet.ready;
  if (signals || remoteShutdown) return;
  logger.system('');
  for (const line of formatSummary(rows).split('\n')) logger.system(line);
  const running = rows.filter((r) => r.pid || r.status === 'restarting' || (r.container && r.status === 'ready'));
  const failed = rows.filter((r) => r.status === 'failed' || r.status === 'skipped' || r.status === 'crashed');
  logger.system('');
  const watching = fleet.watching();
  if (!running.length && !watching.length) {
    logger.system(failed.length ? 'No services are running; exiting.' : 'No new services were started.');
    return shutdown(failed.length ? 1 : 0);
  }
  logger.system(`Logs: ${path.relative(process.cwd(), config.logDir) || '.'}/<service>.log · Ctrl+C stops everything${running.some((r) => r.container) ? ' but the containers' : ''}`);
  if (watching.length) logger.system(`Watching for changes: ${watching.join(', ')}`);
  else if (opts.watch) logger.system('--watch: nothing to watch. Services with a build are watched by default; add watch: true to others.');

  await fleet.allExited;
  if (signals || remoteShutdown) return;
  logger.system('Every service started by devfleet has exited.');
  return shutdown(1);
}

async function cmdStatus(opts: Args): Promise<void> {
  const config = requireConfig(opts);
  const live = await sendControl(controlPath(config), { cmd: 'status' }).catch((err: Error) => {
    if (err instanceof UnsafeControlDirError) console.error(err.message);
    return null;
  });
  const managed = new Map((live?.rows ?? []).map((r) => [r.name, r]));
  const rows = await Promise.all(
    Object.values(config.services).map(async (svc): Promise<string[]> => {
      if (!svc.port) {
        const checked = svc.health.type !== 'none';
        const healthy = checked && (await checkOnce(svc.health));
        const row = managed.get(svc.name);
        if (row?.pid || (row?.container && row.status === 'ready')) {
          return [svc.name, '', healthy || !checked ? '● running' : '◐ running, health failing', row.container ? `container ${row.container}` : `PID ${row.pid}`];
        }
        if (healthy) return [svc.name, '', '● healthy', ''];
        return [svc.name, '', managed.has(svc.name) ? '○ stopped' : '? no port', ''];
      }
      const port = String(svc.port);
      if (!(await isPortOpen(svc.port))) return [svc.name, port, '○ stopped', ''];
      const who = describeListeners(await findListeners(svc.port));
      const healthy = await checkOnce(svc.health);
      return [svc.name, port, healthy ? '● healthy' : '◐ port open, health failing', who];
    }),
  );
  if (!live) {
    console.log(formatTable([['SERVICE', 'PORT', 'STATUS', 'PROCESS'], ...rows]));
    return;
  }
  const withFleet = rows.map(([name = '', port = '', status = '', who = '']) => {
    const row = managed.get(name);
    const owner = row?.container ? `container ${row.container}` : who;
    const restarts = row?.restarts ? ` · restarted ${row.restarts}×` : '';
    return [name, port, status, row ? `${statusLabel(row.status)}${restarts}` : '', owner];
  });
  console.log(`devfleet up is running (PID ${live.pid})`);
  console.log(formatTable([['SERVICE', 'PORT', 'STATUS', 'FLEET', 'PROCESS'], ...withFleet]));
}

async function cmdControl(opts: Args, cmd: 'restart' | 'start' | 'stop'): Promise<void> {
  const config = requireConfig(opts);
  if (!opts._.length) fail(`Name a service or group, e.g. devfleet ${cmd} account-service`);
  let names: string[];
  try {
    names = resolveTargets(config, opts._, { withDeps: cmd === 'start' && opts.deps !== false });
  } catch (err) {
    fail((err as Error).message);
  }
  const request = cmd === 'stop' ? { cmd, names } : { cmd, names, build: opts.build !== false };
  const result = await sendControl(controlPath(config), request, (line) => console.log(line));
  if (!result) {
    const hint = cmd === 'start' ? `Run devfleet up ${opts._.join(' ')} instead.` : 'Start one with `devfleet up`.';
    fail(`No devfleet up is running for this project. ${hint}`);
  }
  if (result.rows) {
    const affected = result.rows.filter((r) => names.includes(r.name));
    if (affected.length) console.log(formatSummary(affected));
  }
  if (!result.ok) fail(result.error ?? `${cmd} failed`);
}

function cmdLogs(opts: Args): void {
  const config = requireConfig(opts);
  const name = opts._[0];
  if (!name) fail('Name a service, e.g. devfleet logs account-service -f');
  if (!config.services[name] && name !== 'infra') fail(`Unknown service: ${name}`);
  const file = path.join(config.logDir, `${name}.log`);
  if (!fs.existsSync(file)) fail(`No logs yet: ${path.relative(process.cwd(), file)}`);
  const lines = str(opts.n) ?? '100';
  const args = ['-n', lines, ...(opts.follow ? ['-f'] : []), file];
  spawn('tail', args, { stdio: 'inherit' })
    .on('error', () => {
      if (!/^\d+$/.test(lines)) fail(`-n needs a number of lines, not ${lines}`);
      tail(file, process.stdout, { lines: Number(lines), follow: Boolean(opts.follow) }).catch((err: Error) => fail(err.message));
    })
    .on('exit', (code) => process.exit(code ?? 0));
}

async function cmdDown(opts: Args): Promise<void> {
  const config = requireConfig(opts);
  const stopped = await sendControl(controlPath(config), { cmd: 'shutdown' }, (line) => console.log(line));
  if (stopped) console.log(`Stopped the running devfleet up (PID ${stopped.pid}).`);
  const released = await stopContainers(config.root, undefined, (names) => console.log(`Stopping the service containers: ${names.join(', ')}`));
  if (!config.infra?.services.length) {
    if (stopped || released.length) return;
    fail('No infra is configured.');
  }
  spawn('docker', composeArgs(config.infra, 'stop'), { cwd: config.root, stdio: 'inherit' })
    .on('error', (err) => fail(`Could not run docker to stop the infra containers: ${err.message}. Check that Docker is installed.`))
    .on('exit', (code) => process.exit(code ?? 1));
}

const COMMANDS = new Map<string, { run: (opts: Args) => void | Promise<void>; flags: readonly string[] }>([
  ['init', { run: cmdInit, flags: ['jar', 'print', 'force'] }],
  ['up', { run: cmdUp, flags: ['deps', 'infra', 'down', 'build', 'only', 'quiet', 'dry-run', 'watch', 'local'] }],
  ['status', { run: cmdStatus, flags: [] }],
  ['ps', { run: cmdStatus, flags: [] }],
  ['start', { run: (opts) => cmdControl(opts, 'start'), flags: ['deps', 'build'] }],
  ['restart', { run: (opts) => cmdControl(opts, 'restart'), flags: ['build'] }],
  ['stop', { run: (opts) => cmdControl(opts, 'stop'), flags: [] }],
  ['logs', { run: cmdLogs, flags: ['follow', 'n'] }],
  ['down', { run: cmdDown, flags: [] }],
]);
const COMMON_FLAGS = ['config', 'help', 'version'];

let opts: Args;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (err) {
  fail((err as Error).message);
}
const command = opts._.shift();
if (opts.version) {
  console.log(version);
} else if (opts.help || !command || command === 'help') {
  process.stdout.write(HELP);
} else {
  const entry = COMMANDS.get(command);
  if (!entry) fail(`Unknown command: ${command}\n\n${HELP}`);
  const unknown = unknownFlags(opts, [...COMMON_FLAGS, ...entry.flags]);
  if (unknown.length) fail(`Unknown option for devfleet ${command}: ${unknown.join(', ')}. Run devfleet --help to see the options.`);
  Promise.resolve(entry.run(opts)).catch((err: Error) =>
    fail(err instanceof UnsafeControlDirError ? err.message : (err.stack ?? err.message)),
  );
}
