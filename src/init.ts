import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { parseEnv } from './config.ts';
import { waves } from './graph.ts';
import { RULES, type DetectorRule } from './detectors.ts';
import { nodeStack } from './node.ts';
import { pythonStack } from './python.ts';
import { springStack } from './spring.ts';
import { expandShellVars, slashPath, toPort, type ComposeService, type Stack, type StackApp, type StackContext } from './stack.ts';
import { COMPOSE_FILES, isRecord } from './types.ts';

const SKIP_DIRS = new Set(['node_modules', 'build', 'target', 'out', 'bin', 'dist', 'gradle', 'src', 'venv', '__pycache__']);
const MAX_DEPTH = 3;
const NODE_INSPECTOR_PORT = 9229;
const STACKS: readonly Stack[] = [springStack, nodeStack, pythonStack];

export interface DetectedApp extends StackApp {
  stack: Stack;
  name: string;
  composeName: string | null;
  roles: string[];
  dependsOn: string[];
}

export interface DetectedProject {
  root: string;
  jar: boolean;
  envFile: string | null;
  apps: DetectedApp[];
  composeFile: string | null;
  infra: string[];
  warnings: string[];
}

interface ComposeProject {
  file: string;
  services: Record<string, ComposeService>;
}

export function detectProject(
  rootDir: string,
  { useDocker = true, jar = false }: { useDocker?: boolean; jar?: boolean } = {},
): DetectedProject {
  const root = path.resolve(rootDir);
  const envFile = fs.existsSync(path.join(root, '.env')) ? '.env' : null;
  const envVars = envFile ? parseEnv(fs.readFileSync(path.join(root, envFile), 'utf8')) : {};
  const compose = loadCompose(root, useDocker, envVars);
  const composeServices = Object.values(compose?.services ?? {});
  const apps: DetectedApp[] = [];
  walk(root, 0, { root, envVars, jar, composeFor: (dir) => composeServices.find((s) => s.buildDir === dir) }, apps);

  const byDir = new Map<string, DetectedApp>();
  for (const app of apps) if (!byDir.has(app.dir)) byDir.set(app.dir, app);
  const composeToApp = new Map<string, DetectedApp>();
  for (const svc of composeServices) {
    const app = svc.buildDir ? byDir.get(svc.buildDir) : undefined;
    if (app && !app.composeName) {
      app.composeName = svc.name;
      composeToApp.set(svc.name, app);
    }
  }

  const usedNames = new Set<string>();
  for (const app of apps) {
    const first = byDir.get(app.dir);
    const base = app.composeName ?? (first && first !== app ? `${first.name}-${app.stack.id}` : kebab(path.basename(app.dir)));
    let name = base;
    for (let n = 2; usedNames.has(name); n += 1) name = `${base}-${n}`;
    usedNames.add(name);
    app.name = name;
  }

  const infra = new Set<string>();
  const addInfra = (name: string): void => {
    const svc = compose?.services[name];
    if (!svc || infra.has(name) || composeToApp.has(name)) return;
    infra.add(name);
    svc.dependsOn.forEach(addInfra);
  };
  if (compose) {
    for (const app of apps) {
      if (!app.composeName) continue;
      for (const dep of compose.services[app.composeName]?.dependsOn ?? []) {
        const target = composeToApp.get(dep);
        if (target) addDependency(apps, app, target);
        else addInfra(dep);
      }
    }
  }

  const warnings: string[] = [];
  for (const rule of RULES) {
    const users = apps.filter((a) => a.facts && rule.uses(a.facts));
    if (!users.length) continue;
    const server = rule.serves ? apps.find((a) => a.facts && rule.serves!(a.facts)) : undefined;
    if (server) {
      server.roles.push(rule.label);
      for (const app of users) if (app !== server) addDependency(apps, app, server);
      continue;
    }
    const infraService = compose && findInfraService(rule, compose, composeToApp);
    if (infraService) {
      addInfra(infraService);
      continue;
    }
    warnings.push(
      `Apps use ${rule.label} (${users.map((a) => a.name).join(', ')}), ` +
        `but no ${rule.label} server was found. Start it yourself, or add it to compose.yaml and list it under infra.`,
    );
  }
  for (const app of apps) warnings.push(...app.warnings.map((w) => `${app.name}: ${w}`));
  warnings.push(...sharedPorts(apps));

  return {
    root,
    jar,
    envFile,
    apps,
    composeFile: compose?.file ?? null,
    infra: compose ? Object.keys(compose.services).filter((n) => infra.has(n)) : [],
    warnings,
  };
}

function sharedPorts(apps: readonly DetectedApp[]): string[] {
  const byPort = new Map<number, DetectedApp[]>();
  for (const app of apps) {
    if (app.port) byPort.set(app.port, [...(byPort.get(app.port) ?? []), app]);
  }
  return [...byPort]
    .filter(([, users]) => users.length > 1 && users.some((a) => a.stack !== springStack))
    .map(
      ([port, users]) =>
        `Port ${port} is used by more than one service (${users.map((a) => a.name).join(', ')}). ` +
        'Only one of them can run on it, so change the others in the app and here.',
    );
}

function addDependency(apps: readonly DetectedApp[], app: DetectedApp, target: DetectedApp): boolean {
  if (app === target || app.dependsOn.includes(target.name)) return false;
  const byName = new Map(apps.map((a) => [a.name, a]));
  const seen = new Set<string>();
  const reaches = (from: DetectedApp): boolean => {
    if (from === app) return true;
    if (seen.has(from.name)) return false;
    seen.add(from.name);
    return from.dependsOn.some((dep) => {
      const next = byName.get(dep);
      return next ? reaches(next) : false;
    });
  };
  if (reaches(target)) return false;
  app.dependsOn.push(target.name);
  return true;
}

function findInfraService(
  rule: DetectorRule,
  compose: ComposeProject,
  composeToApp: ReadonlyMap<string, DetectedApp>,
): string | null {
  if (!rule.infraImage) return null;
  const pattern = rule.infraImage;
  const svc = Object.values(compose.services).find(
    (s) => !composeToApp.has(s.name) && (pattern.test(s.name) || (s.image != null && pattern.test(s.image))),
  );
  return svc?.name ?? null;
}

function walk(dir: string, depth: number, ctx: StackContext, acc: DetectedApp[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const names = new Set(entries.map((e) => e.name));
  let own = ctx;
  for (const stack of STACKS) {
    const app = stack.detect(dir, names, own);
    if (!app) continue;
    acc.push({ ...app, stack, name: '', composeName: null, roles: [], dependsOn: [] });
    own = { ...ctx, composeFor: () => undefined };
  }
  if (depth >= MAX_DEPTH) return;
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) {
      walk(path.join(dir, entry.name), depth + 1, ctx, acc);
    }
  }
}

function loadCompose(root: string, useDocker: boolean, envVars: Record<string, string>): ComposeProject | null {
  const file = COMPOSE_FILES.find((f) => fs.existsSync(path.join(root, f)));
  if (!file) return null;
  let doc: unknown = null;
  if (useDocker) {
    const res = spawnSync('docker', ['compose', '-f', file, 'config', '--format', 'json'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 20_000,
    });
    if (res.status === 0) {
      try {
        doc = JSON.parse(res.stdout);
      } catch {
        doc = null;
      }
    }
  }
  if (!doc) {
    try {
      doc = YAML.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    } catch {
      return null;
    }
  }
  const services: Record<string, ComposeService> = {};
  const rawServices = isRecord(doc) && isRecord(doc.services) ? doc.services : {};
  for (const [name, s] of Object.entries(rawServices)) {
    if (!isRecord(s)) continue;
    let buildDir: string | null = null;
    if (s.build) {
      const build = isRecord(s.build) ? s.build : { context: s.build };
      const context = path.resolve(root, String(build.context ?? '.'));
      buildDir = build.dockerfile ? path.dirname(path.resolve(context, String(build.dockerfile))) : context;
    }
    const dependsOn = Array.isArray(s.depends_on)
      ? s.depends_on.map(String)
      : Object.keys(isRecord(s.depends_on) ? s.depends_on : {});
    services[name] = {
      name,
      buildDir,
      image: typeof s.image === 'string' ? s.image : null,
      dependsOn,
      containerPort: containerPort(s.ports, envVars),
      envPort: environmentPort(s.environment, envVars),
    };
  }
  return { file, services };
}

function containerPort(ports: unknown, envVars: Record<string, string>): number | null {
  const targets = (Array.isArray(ports) ? ports : [])
    .map((p) => {
      const target = isRecord(p) ? p.target : expandShellVars(String(p), envVars).split('/')[0]!.split(':').pop();
      return toPort(String(target));
    })
    .filter((port) => port !== NODE_INSPECTOR_PORT);
  return new Set(targets).size === 1 ? targets[0]! : null;
}

function environmentPort(environment: unknown, envVars: Record<string, string>): number | null {
  const value = Array.isArray(environment)
    ? environment.map(String).find((e) => e.startsWith('PORT='))?.slice('PORT='.length)
    : isRecord(environment) && environment.PORT != null
      ? String(environment.PORT)
      : null;
  return value == null ? null : toPort(expandShellVars(value, envVars));
}

export function renderConfig(project: DetectedProject): string {
  const lines = [
    '# devfleet config — a draft generated by `devfleet init`. Edit it to fit your setup.',
    '# Run: devfleet up [service or group ...]',
    '',
  ];
  if (project.warnings.length) {
    lines.push('# Please check:', ...project.warnings.map((w) => `#   - ${w}`), '');
  }
  if (project.envFile) lines.push('# Environment file injected into every service', `env_file: ${scalar(project.envFile)}`, '');
  if (project.composeFile && (project.infra.length || project.apps.some((a) => a.composeName))) {
    lines.push(
      '# Infrastructure started with Docker Compose before the apps (DB, cache, message broker, ...)',
      'infra:',
      `  compose_file: ${scalar(project.composeFile)}`,
      `  services: [${project.infra.map(scalar).join(', ')}]`,
      '  # stop_on_exit: true   # also stop the infra when devfleet exits',
      '',
    );
  }
  if (project.jar && (!project.apps.length || project.apps.some((a) => a.jar))) {
    lines.push(
      '# Jar mode: each app is built once and run with java -jar, so no Gradle daemon stays busy per app.',
      '# Builds run one at a time and reuse one daemon, which is stopped once the builds are done.',
      '# `devfleet restart <name>` rebuilds before restarting.',
      '# build_concurrency: 2   # build several apps at once (faster, but one daemon each)',
      '# gradle_daemon: keep    # keep the build daemon after builds (faster rebuilds, more memory)',
      '',
      '# JVM options for every jar service; a service\'s own java_opts come after these and win.',
      '# -XX:TieredStopAtLevel=1 is what bootRun uses. Add -Xmx256m -XX:+UseSerialGC for even less memory.',
      'java_opts: -XX:TieredStopAtLevel=1',
      '',
    );
  }
  if (project.apps.some((a) => a.composeName)) {
    lines.push('# container: the Compose service that runs the app instead of its source with `devfleet up --local <name>`');
  }
  lines.push('services:');
  const byName = Object.fromEntries(project.apps.map((a) => [a.name, a]));
  const ordered = waves(byName, project.apps.map((a) => a.name)).flat();
  for (const name of ordered) {
    const app = byName[name]!;
    if (app.roles.length) lines.push(`  # ${app.roles.join(', ')} server`);
    lines.push(`  ${scalar(name)}:`);
    lines.push(`    dir: ${scalar(slashPath(project.root, app.runDir) || '.')}`);
    if (app.build && app.jar) {
      if (app.build.dir === app.runDir) {
        lines.push(`    build: ${scalar(app.build.cmd)}`);
      } else {
        lines.push('    build:', `      cmd: ${scalar(app.build.cmd)}`, `      dir: ${scalar(slashPath(project.root, app.build.dir) || '.')}`);
      }
      lines.push(`    jar: ${scalar(app.jar)}`, '    # java_opts: -Xmx512m   # this service only, after the top-level java_opts');
    } else {
      lines.push(`    cmd: ${scalar(app.cmd)}`);
    }
    const env = Object.entries(app.env).map(([key, value]) => `${key}: ${scalar(value)}`);
    if (env.length) lines.push(`    env: { ${env.join(', ')} }`);
    if (app.port) lines.push(`    port: ${app.port}`);
    else lines.push('    # port: not found. Set the port this service listens on, or it counts as ready as soon as it starts');
    if (app.composeName) lines.push(`    container: ${scalar(app.composeName)}`);
    if (app.dependsOn.length) lines.push(`    depends_on: [${app.dependsOn.map(scalar).join(', ')}]`);
    if (app.health) lines.push(`    health: ${scalar(app.health)}`);
    else if (app.port) lines.push('    # health: when omitted, the service is ready once the port accepts connections');
    lines.push('');
  }
  if (!project.apps.length) lines.push('  # No Spring Boot, Node, or Python services were found. Add your services here.', '');
  lines.push(
    '# Group services you often start together, then run `devfleet up core`.',
    '# groups:',
    `#   core: [${ordered.slice(0, 2).join(', ')}]`,
  );
  return `${lines.join('\n')}\n`;
}

export function scalar(value: string): string {
  const plain = /^[A-Za-z0-9_./][A-Za-z0-9_./ :=-]*$/.test(value) && !/: |\s#|:$|\s$/.test(value);
  if (!plain) return JSON.stringify(value);
  try {
    return YAML.parse(value) === value ? value : JSON.stringify(value);
  } catch {
    return JSON.stringify(value);
  }
}

export function kebab(name: string): string {
  return (
    name
      .normalize('NFC')
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'app'
  );
}
