import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { readText, toPort, type Stack, type StackApp, type StackContext } from './stack.ts';
import { isRecord } from './types.ts';

const BUILD_FILES = ['build.gradle.kts', 'build.gradle', 'pom.xml'] as const;
const APP_CONFIGS = ['application.yml', 'application.yaml', 'application.properties'] as const;

interface FoundApp {
  dir: string;
  buildFile: (typeof BUILD_FILES)[number];
  buildText: string;
  appConfig: string;
}

export const springStack: Stack = {
  id: 'spring',
  label: 'Spring Boot apps',
  detect(dir, files, ctx) {
    const buildFile = BUILD_FILES.find((f) => files.has(f));
    if (!buildFile) return null;
    const resources = path.join(dir, 'src', 'main', 'resources');
    const appConfig = APP_CONFIGS.map((f) => path.join(resources, f)).find((f) => fs.existsSync(f));
    const buildText = appConfig ? readText(path.join(dir, buildFile)) : null;
    if (!appConfig || !buildText || !/org\.springframework\.boot|spring-boot/.test(buildText)) return null;
    return describeApp({ dir, buildFile, buildText, appConfig }, ctx);
  },
};

function describeApp(app: FoundApp, { root, envVars, jar }: StackContext): StackApp {
  const props = readSpringProps(app.appConfig);
  const resolve = (key: string): string | null =>
    props[key] == null ? null : resolvePlaceholders(String(props[key]), envVars);
  const port = toPort(resolve('server.port')) ?? 8080;
  const managementPort = toPort(resolve('management.server.port'));
  const basePath = trimSlash(resolve('management.endpoints.web.base-path') ?? '/actuator');
  const contextPath = trimSlash(resolve('server.servlet.context-path') ?? '');
  const hasActuator = /spring-boot-starter-actuator/.test(app.buildText);
  let health: string | null = null;
  if (hasActuator) {
    health =
      managementPort && managementPort !== port
        ? `http://127.0.0.1:${managementPort}${basePath}/health`
        : `http://127.0.0.1:${port}${contextPath}${basePath}/health`;
  }
  return {
    dir: app.dir,
    port,
    health,
    ...(jar ? jarCommand(app, root) : { ...runCommand(app, root), build: null, jar: null }),
    env: {},
    facts: { buildText: app.buildText, props },
    warnings: [],
  };
}

function runCommand(app: FoundApp, root: string): { runDir: string; cmd: string } {
  const gradle = app.buildFile !== 'pom.xml';
  const wrapper = gradle ? 'gradlew' : 'mvnw';
  const task = gradle ? 'bootRun' : 'spring-boot:run';
  if (fs.existsSync(path.join(app.dir, wrapper))) return { runDir: app.dir, cmd: `./${wrapper} ${task}` };
  for (let dir = path.dirname(app.dir); dir.startsWith(root); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, wrapper))) {
      const rel = path.relative(dir, app.dir).split(path.sep);
      const cmd = gradle ? `./gradlew :${rel.join(':')}:bootRun` : `./mvnw -pl ${rel.join('/')} spring-boot:run`;
      return { runDir: dir, cmd };
    }
    if (dir === root) break;
  }
  return { runDir: app.dir, cmd: gradle ? 'gradle bootRun' : 'mvn spring-boot:run' };
}

function jarCommand(app: FoundApp, root: string): Pick<StackApp, 'runDir' | 'cmd' | 'build' | 'jar'> {
  const gradle = app.buildFile !== 'pom.xml';
  const wrapper = gradle ? 'gradlew' : 'mvnw';
  const jar = gradle ? 'build/libs/*.jar' : 'target/*.jar';
  const result = (cmd: string, dir: string) => ({ runDir: app.dir, cmd: '', build: { cmd, dir }, jar });
  if (fs.existsSync(path.join(app.dir, wrapper))) {
    return result(gradle ? './gradlew bootJar' : './mvnw -q -DskipTests package', app.dir);
  }
  for (let dir = path.dirname(app.dir); dir.startsWith(root); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, wrapper))) {
      const rel = path.relative(dir, app.dir).split(path.sep);
      const cmd = gradle ? `./gradlew :${rel.join(':')}:bootJar` : `./mvnw -q -DskipTests -pl ${rel.join('/')} -am package`;
      return result(cmd, dir);
    }
    if (dir === root) break;
  }
  return result(gradle ? 'gradle bootJar' : 'mvn -q -DskipTests package', app.dir);
}

export function readSpringProps(file: string): Record<string, unknown> {
  const text = fs.readFileSync(file, 'utf8');
  const result: Record<string, unknown> = {};
  if (file.endsWith('.properties')) {
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      const match = line.match(/^([^=:\s]+)\s*[=:]\s*(.*)$/);
      if (match) result[match[1]!] = match[2];
    }
    return result;
  }
  for (const doc of YAML.parseAllDocuments(text)) {
    const value: unknown = doc.toJS();
    if (!isRecord(value)) continue;
    const flat: Record<string, unknown> = {};
    flatten(value, '', flat);
    if (flat['spring.config.activate.on-profile'] || flat['spring.profiles']) continue;
    Object.assign(result, flat);
  }
  return result;
}

function flatten(value: Record<string, unknown>, prefix: string, out: Record<string, unknown>): void {
  for (const [key, child] of Object.entries(value)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (isRecord(child)) flatten(child, full, out);
    else out[full] = child;
  }
}

export function resolvePlaceholders(text: string, env: Record<string, string>): string {
  return text.replace(
    /\$\{([^:}]+)(?::([^}]*))?\}/g,
    (_, key: string, fallback: string | undefined) => env[key] ?? fallback ?? '',
  );
}

function trimSlash(value: string): string {
  if (!value || value === '/') return '';
  return `/${value.replace(/^\/+|\/+$/g, '')}`;
}
