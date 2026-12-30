import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { findCycle } from './graph.ts';
import { isRecord, type Build, type Config, type GradleDaemonPolicy, type Health, type Infra, type RestartPolicy, type Service, type Watch } from './types.ts';

export const CONFIG_NAMES = ['devfleet.yaml', 'devfleet.yml'] as const;
const DEFAULT_HEALTH_TIMEOUT = 180;
const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_STOP_TIMEOUT = 15;
const SERVICE_NAME = /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}._@+-]{0,127}$/u;
const MAX_SECONDS = 2_147_483;
const TOP_KEYS = ['env_file', 'env', 'restart', 'max_restarts', 'java_opts', 'services', 'groups', 'infra', 'log_dir', 'build_concurrency', 'gradle_daemon'];
const SERVICE_KEYS = ['dir', 'cmd', 'build', 'jar', 'java_opts', 'env', 'env_file', 'depends_on', 'port', 'health', 'stop_timeout', 'restart', 'max_restarts', 'watch', 'container'];
const HEALTH_KEYS = ['http', 'tcp', 'timeout', 'interval'];
const INFRA_KEYS = ['compose_file', 'compose_files', 'services', 'stop_on_exit', 'timeout'];
const BUILD_KEYS = ['cmd', 'dir'];
const DEFAULT_WATCH = ['src', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'pom.xml'];
const ALIASES: Record<string, string> = { command: 'cmd', environment: 'env', working_dir: 'dir', healthcheck: 'health' };

export function findConfig(start: string = process.cwd()): string | null {
  let dir = path.resolve(start);
  for (;;) {
    for (const name of CONFIG_NAMES) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return file;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match as [string, string, string];
    const double = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(rawValue);
    const single = /^'([^']*)'\s*(?:#.*)?$/.exec(rawValue);
    if (double) env[key] = double[1]!.replace(/\\([nrt"\\])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c);
    else if (single) env[key] = single[1]!;
    else env[key] = rawValue.replace(/\s+#.*$/, '');
  }
  return env;
}

export function readEnvFile(file: string | null): Record<string, string> {
  if (!file) return {};
  if (!fs.existsSync(file)) throw new Error(`env file not found: ${file}`);
  return parseEnv(fs.readFileSync(file, 'utf8'));
}

export function loadConfig(file: string): Config {
  const root = path.dirname(path.resolve(file));
  let raw: unknown;
  try {
    raw = YAML.parse(fs.readFileSync(file, 'utf8'), { merge: true }) ?? {};
  } catch (err) {
    throw new Error(`Cannot read ${path.basename(file)}: ${(err as Error).message}`);
  }
  const config = normalizeConfig(raw, root);
  config.file = path.resolve(file);
  return config;
}

export function normalizeConfig(raw: unknown, root: string): Config {
  const errors: string[] = [];
  const data = isRecord(raw) ? raw : {};
  if (raw != null && !isRecord(raw)) errors.push('The top level of the config file must be a "key: value" mapping.');
  checkKeys(data, TOP_KEYS, '', '', errors);

  const defaults = {
    restart: normalizeRestart(data.restart, 'restart', 'no', errors),
    maxRestarts: normalizeCount(data.max_restarts, 'max_restarts', DEFAULT_MAX_RESTARTS, errors),
    javaOpts: normalizeJavaOpts(data.java_opts, 'java_opts', errors),
  };
  const services: Record<string, Service> = Object.create(null);
  const rawServices = data.services ?? {};
  if (!isRecord(rawServices)) {
    errors.push('services must be a "name: settings" mapping.');
  } else {
    for (const [name, s] of Object.entries(rawServices)) {
      if (!isRecord(s)) {
        errors.push(`${name}: settings are empty.`);
        continue;
      }
      if (!SERVICE_NAME.test(name)) {
        errors.push(`${name}: service names may use only letters, digits, and . _ - @ + (no spaces or slashes).`);
      } else if (name === 'infra' && isRecord(data.infra)) {
        errors.push('infra: this name is taken by the infra containers; rename the service.');
      }
      checkKeys(s, SERVICE_KEYS, `${name}: `, '', errors);
      const cmd = text(s.cmd, `${name}: cmd`, 'a shell command', errors);
      const jar = normalizeJar(s.jar, name, errors);
      if (cmd && jar) errors.push(`${name}: use either cmd or jar, not both.`);
      else if (!cmd && !jar && isBlank(s.cmd) && isBlank(s.jar)) errors.push(`${name}: cmd is required (or jar, to run a jar with java -jar).`);
      if (cmd && !jar && s.java_opts != null) errors.push(`${name}: java_opts only applies to jar services; put JVM options in cmd instead.`);
      const dir = path.resolve(root, text(s.dir, `${name}: dir`, 'a folder path', errors) ?? '.');
      const rawPort = s.port == null ? null : integer(s.port);
      const port = rawPort != null && Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : null;
      if (rawPort != null && port == null) errors.push(`${name}: port must be an integer between 1 and 65535.`);
      const envFile = text(s.env_file, `${name}: env_file`, 'a file path', errors);
      const build = normalizeBuild(s.build, dir, root, name, errors);
      services[name] = {
        name,
        dir,
        cmd: cmd ?? '',
        build,
        jar,
        javaOpts: [defaults.javaOpts, normalizeJavaOpts(s.java_opts, `${name}: java_opts`, errors)].filter(Boolean).join(' '),
        env: normalizeEnv(s.env, `${name}: env`, errors),
        envFile: envFile ? path.resolve(root, envFile) : null,
        dependsOn: toList(s.depends_on),
        port,
        health: normalizeHealth(s.health, port, name, errors),
        stopTimeout: normalizeSeconds(s.stop_timeout, `${name}: stop_timeout`, DEFAULT_STOP_TIMEOUT, errors, { zero: true }),
        restart: normalizeRestart(s.restart, `${name}: restart`, defaults.restart, errors),
        maxRestarts: normalizeCount(s.max_restarts, `${name}: max_restarts`, defaults.maxRestarts, errors),
        watch: normalizeWatch(s.watch, dir, name, build != null, errors),
        container: normalizeContainer(s.container, name, errors),
      };
    }
  }

  for (const svc of Object.values(services)) {
    for (const dep of svc.dependsOn) {
      if (!services[dep]) errors.push(`${svc.name}: depends_on refers to undefined service '${dep}'.`);
    }
  }
  const cycle = errors.length ? null : findCycle(services);
  if (cycle) errors.push(`Dependency cycle: ${cycle.join(' → ')}`);

  const groups: Record<string, string[]> = Object.create(null);
  if (data.groups != null && !isRecord(data.groups)) errors.push('groups must be a "name: [services]" mapping.');
  for (const [group, list] of Object.entries(isRecord(data.groups) ? data.groups : {})) {
    if (services[group]) errors.push(`groups.${group}: a group cannot have the same name as a service.`);
    groups[group] = toList(list);
    for (const name of groups[group]) {
      if (!services[name]) errors.push(`groups.${group}: refers to undefined service '${name}'.`);
    }
  }

  let infra: Infra | null = null;
  if (data.infra != null && !isRecord(data.infra)) errors.push('infra must be a mapping such as { compose_file: compose.yaml, services: [db] }.');
  if (isRecord(data.infra)) {
    checkKeys(data.infra, INFRA_KEYS, '', 'infra.', errors);
    const stopOnExit = data.infra.stop_on_exit ?? false;
    if (typeof stopOnExit !== 'boolean') errors.push('infra.stop_on_exit must be true or false.');
    infra = {
      composeFiles: toList(data.infra.compose_files ?? data.infra.compose_file ?? 'compose.yaml').map((f) =>
        path.resolve(root, f),
      ),
      services: toList(data.infra.services),
      stopOnExit: stopOnExit === true,
      timeout: normalizeSeconds(data.infra.timeout, 'infra.timeout', DEFAULT_HEALTH_TIMEOUT, errors),
    };
  }

  const owners = new Map<string, string>();
  for (const { name, container } of Object.values(services)) {
    if (!container) continue;
    if (owners.has(container)) errors.push(`${name}: container ${container} is already used by ${owners.get(container)}.`);
    if (infra?.services.includes(container)) errors.push(`${name}: container ${container} is also listed in infra.services; list it in one place.`);
    owners.set(container, name);
  }

  const envFile = text(data.env_file, 'env_file', 'a file path', errors);
  return {
    root,
    envFile: envFile ? path.resolve(root, envFile) : null,
    env: normalizeEnv(data.env, 'env', errors),
    services,
    groups,
    infra,
    logDir: path.resolve(root, text(data.log_dir, 'log_dir', 'a folder path', errors) ?? '.devfleet/logs'),
    buildConcurrency: normalizeBuildConcurrency(data.build_concurrency, errors),
    gradleDaemon: normalizeGradleDaemon(data.gradle_daemon, errors),
    errors,
  };
}

function normalizeContainer(value: unknown, name: string, errors: string[]): string | null {
  if (value == null) return null;
  if (typeof value === 'string' && /^[a-zA-Z0-9._-]+$/.test(value)) return value;
  errors.push(`${name}: container must be the name of a service in the Compose file.`);
  return null;
}

function normalizeHealth(health: unknown, port: number | null, name: string, errors: string[]): Health {
  const base = { timeout: DEFAULT_HEALTH_TIMEOUT, interval: 1 };
  if (health == null) return port ? { ...base, type: 'tcp', port } : { ...base, type: 'none' };
  if (typeof health === 'string') {
    if (isHttpUrl(health)) return { ...base, type: 'http', url: health };
    if (health === 'none') return { ...base, type: 'none' };
    if (health === 'tcp' && port) return { ...base, type: 'tcp', port };
    if (health === 'tcp') errors.push(`${name}: health: tcp needs a port; set port, or use health: { tcp: <port> }.`);
    else errors.push(`${name}: health must be an http(s) URL, "tcp", or "none".`);
    return { ...base, type: 'none' };
  }
  if (!isRecord(health)) {
    errors.push(`${name}: invalid health setting.`);
    return { ...base, type: 'none' };
  }
  checkKeys(health, HEALTH_KEYS, `${name}: `, 'health.', errors);
  if (health.http != null && health.tcp != null) {
    errors.push(`${name}: use either health.http or health.tcp, not both.`);
    return { ...base, type: 'none' };
  }
  const merged = {
    timeout: normalizeSeconds(health.timeout, `${name}: health.timeout`, base.timeout, errors),
    interval: normalizeSeconds(health.interval, `${name}: health.interval`, base.interval, errors),
  };
  if (health.http != null) {
    if (isHttpUrl(health.http)) return { ...merged, type: 'http', url: health.http };
    errors.push(`${name}: health.http must be an http(s) URL.`);
    return { ...merged, type: 'none' };
  }
  if (health.tcp != null) {
    if (health.tcp === true && port) return { ...merged, type: 'tcp', port };
    const tcp = integer(health.tcp);
    if (Number.isInteger(tcp) && tcp > 0 && tcp < 65536) return { ...merged, type: 'tcp', port: tcp };
    errors.push(`${name}: health.tcp must be a port number between 1 and 65535${port ? ' (or true for the service port)' : ''}.`);
    return { ...merged, type: 'none' };
  }
  if (port) return { ...merged, type: 'tcp', port };
  return { ...merged, type: 'none' };
}

function normalizeBuild(value: unknown, dir: string, root: string, name: string, errors: string[]): Build | null {
  if (value == null || value === '') return null;
  if (typeof value === 'string') return { cmd: value, dir };
  if (isRecord(value) && typeof value.cmd === 'string' && value.cmd) {
    checkKeys(value, BUILD_KEYS, `${name}: `, 'build.', errors);
    const buildDir = text(value.dir, `${name}: build.dir`, 'a folder path', errors);
    return { cmd: value.cmd, dir: buildDir == null ? dir : path.resolve(root, buildDir) };
  }
  errors.push(`${name}: build must be a shell command or { cmd, dir }.`);
  return null;
}

function normalizeWatch(value: unknown, dir: string, name: string, hasBuild: boolean, errors: string[]): Watch | null {
  if (value === false || (value == null && !hasBuild)) return null;
  if (value == null || value === true) return { paths: DEFAULT_WATCH.map((p) => path.resolve(dir, p)), explicit: false };
  const list = Array.isArray(value) ? value : [value];
  if (list.length && list.every((p) => typeof p === 'string' && p.trim())) {
    return { paths: list.map((p: string) => path.resolve(dir, p)), explicit: true };
  }
  errors.push(`${name}: watch must be true, false, or a list of paths, e.g. [src, ../common/src].`);
  return null;
}

function normalizeJar(value: unknown, name: string, errors: string[]): string | null {
  const jar = text(value, `${name}: jar`, 'a jar path, e.g. build/libs/*.jar', errors);
  if (!jar) return null;
  if (path.dirname(jar).includes('*')) {
    errors.push(`${name}: jar may use * only in the file name, e.g. build/libs/*.jar.`);
    return null;
  }
  return jar;
}

function normalizeRestart(value: unknown, label: string, fallback: RestartPolicy, errors: string[]): RestartPolicy {
  if (value == null) return fallback;
  if (value === false || value === 'no') return 'no';
  if (value === 'on-failure') return 'on-failure';
  errors.push(`${label} must be "no" or "on-failure".`);
  return fallback;
}

function normalizeGradleDaemon(value: unknown, errors: string[]): GradleDaemonPolicy {
  if (value == null) return 'auto';
  if (value === 'stop' || value === 'keep') return value;
  errors.push('gradle_daemon must be "stop" or "keep".');
  return 'auto';
}

function normalizeJavaOpts(value: unknown, label: string, errors: string[]): string {
  if (value == null) return '';
  if (typeof value !== 'string') {
    errors.push(`${label} must be a string of JVM options, e.g. "-Xmx256m -XX:+UseSerialGC".`);
    return '';
  }
  return value.trim().replace(/\s+/g, ' ');
}

function normalizeSeconds(value: unknown, label: string, fallback: number, errors: string[], { zero = false } = {}): number {
  if (value == null) return fallback;
  const seconds = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (seconds > MAX_SECONDS) {
    errors.push(`${label} is too long; use at most ${MAX_SECONDS} seconds (about 24 days).`);
    return fallback;
  }
  if (Number.isFinite(seconds) && (seconds > 0 || (zero && seconds === 0))) return seconds;
  errors.push(`${label} must be a number of seconds${zero ? ' (0 or more)' : ' greater than 0'}, e.g. ${fallback}.`);
  return fallback;
}

function normalizeBuildConcurrency(value: unknown, errors: string[]): number {
  if (value == null) return 1;
  const count = integer(value);
  if (Number.isInteger(count) && count >= 1) return count;
  errors.push('build_concurrency must be a whole number of 1 or more.');
  return 1;
}

function normalizeCount(value: unknown, label: string, fallback: number, errors: string[]): number {
  if (value == null) return fallback;
  const count = integer(value);
  if (Number.isInteger(count) && count >= 0) return count;
  errors.push(`${label} must be a whole number of 0 or more.`);
  return fallback;
}

function toList(value: unknown): string[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map(String);
  if (isRecord(value)) return Object.keys(value);
  return [String(value)];
}

function normalizeEnv(env: unknown, label: string, errors: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  if (env == null) return result;
  if (!isRecord(env)) {
    errors.push(`${label} must be a "KEY: value" mapping.`);
    return result;
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'object' && value !== null) errors.push(`${label}.${key} must be a single value, not a list or mapping.`);
    else result[key] = value == null ? '' : String(value);
  }
  return result;
}

function text(value: unknown, label: string, what: string, errors: string[]): string | null {
  if (isBlank(value)) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  errors.push(`${label} must be ${what}.`);
  return null;
}

function isBlank(value: unknown): boolean {
  return value == null || value === '';
}

function integer(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) return Number(value);
  return NaN;
}

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value) && URL.canParse(value);
}

function checkKeys(record: Record<string, unknown>, allowed: readonly string[], label: string, prefix: string, errors: string[]): void {
  for (const key of Object.keys(record)) {
    if (allowed.includes(key) || key.startsWith('x-')) continue;
    const alias = ALIASES[key];
    const near = alias && allowed.includes(alias) ? alias : closest(key, allowed);
    errors.push(`${label}unknown setting "${prefix}${key}"${near ? ` (did you mean "${prefix}${near}"?)` : ''}.`);
  }
}

function closest(key: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = 3;
  for (const candidate of candidates) {
    const d = distance(key.toLowerCase(), candidate);
    if (d < bestDistance) [best, bestDistance] = [candidate, d];
  }
  return best;
}

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}
