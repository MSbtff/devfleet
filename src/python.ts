import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from './config.ts';
import { IS_WIN } from './process.ts';
import { DEFAULT_PORTS, cleanPython, findApp, findSelfRun, importsFrom, type AppObject, type SelfRun } from './python-source.ts';
import { expandShellVars, keepPort, readText, slashPath, toPort, type Stack, type StackContext } from './stack.ts';

interface Server {
  command: string[];
  port: number | null;
  env: Record<string, string>;
}

interface Project {
  dir: string;
  ctx: StackContext;
  docker: DockerHints;
  dependsOn: (name: string) => boolean;
}

interface DockerHints {
  file: string | null;
  name: string | null;
  port: number | null;
}

interface Runner {
  prefix: string;
  modules: boolean;
  found: boolean;
}

const MARKER = /^(pyproject\.toml|requirements.*\.txt|Pipfile|setup\.py|manage\.py)$/;
const DEPENDENCY_FILE = /^(pyproject\.toml|requirements.*\.txt|Pipfile|setup\.py)$/;
const ENTRY_NAMES = ['main', 'app', 'server', 'api', 'asgi', 'wsgi', 'run'];
const ENTRY_DIRS = ['', 'app', 'api', 'server', 'backend', 'src', 'src/app'];
const DOCKER_SERVERS = new Set(['uvicorn', 'gunicorn', 'hypercorn', 'fastapi', 'flask', 'manage.py', 'granian']);
const DJANGO_PORT = 8000;
const FIRST_USER_PORT = 1024;

export const pythonStack: Stack = {
  id: 'python',
  label: 'Python services',
  detect(dir, files, ctx) {
    const names = [...files];
    if (!names.some((name) => MARKER.test(name))) return null;
    const project: Project = { dir, ctx, docker: dockerHints(dir, names), dependsOn: dependencies(dir, names) };
    const server = djangoServer(project) ?? pythonServer(project);
    if (!server) return null;
    const runner = findRunner(dir, names, ctx.root);
    const [tool, ...args] = server.command;
    const start = tool === 'python' ? (runner.modules ? 'python' : '') : runner.modules ? tool! : `-m ${tool}`;
    return {
      dir,
      runDir: dir,
      cmd: [runner.prefix, start, ...args].filter(Boolean).join(' '),
      port: server.port,
      health: null,
      build: null,
      jar: null,
      env: { PYTHONUNBUFFERED: '1', ...server.env },
      facts: null,
      warnings: runner.found
        ? []
        : [`no virtual environment was found, so it runs with ${runner.prefix} from PATH. Create .venv and change cmd to use it if packages are missing.`],
    };
  },
};

function djangoServer({ dir, ctx, docker }: Project): Server | null {
  const file = ['manage.py', 'src/manage.py'].find((f) => /DJANGO_SETTINGS_MODULE/.test(readText(path.join(dir, f)) ?? ''));
  if (!file) return null;
  const port = commandPort(dir, ctx, docker) ?? DJANGO_PORT;
  return { command: ['python', file, 'runserver', String(port)], port, env: {} };
}

function pythonServer(project: Project): Server | null {
  const { dir, ctx, docker, dependsOn } = project;
  for (const file of entryFiles(project)) {
    const text = readText(path.join(dir, file));
    if (!text) continue;
    const code = cleanPython(text);
    const app = findApp(code, dependsOn, docker.name);
    const own = findSelfRun(code, app, dependsOn);
    const inSrc = file.startsWith('src/') && !importsFrom(code, 'src');
    if (own && !(own.port === null && own.envName === null && app && docker.port)) {
      const module = moduleName(inSrc ? file.slice('src/'.length) : file);
      const asFile = !module.includes('.') && !file.endsWith('__init__.py');
      if (asFile || !inSrc) return { command: asFile ? ['python', file] : ['python', '-m', module], ...ownPort(own, project) };
    }
    if (app) {
      const port = commandPort(dir, ctx, docker) ?? DEFAULT_PORTS[app.framework];
      return { command: serveCommand(app, file, inSrc, port), port, env: {} };
    }
  }
  return null;
}

function entryFiles({ dir, docker }: Project): string[] {
  const packages = subfolders(path.join(dir, 'src'))
    .map((name) => `src/${name}`)
    .filter((folder) => fs.existsSync(path.join(dir, folder, '__init__.py')));
  const folders = [...new Set([...ENTRY_DIRS, ...packages])];
  const files = folders.flatMap((folder) => [
    ...ENTRY_NAMES.map((name) => path.posix.join(folder, `${name}.py`)),
    ...(folder && folder !== 'src' ? [`${folder}/__init__.py`] : []),
  ]);
  return docker.file ? [docker.file, ...files] : files;
}

function subfolders(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function moduleName(file: string): string {
  return file
    .replace(/\.py$/, '')
    .replace(/\/__init__$/, '')
    .replaceAll('/', '.');
}

function serveCommand(app: AppObject, file: string, inSrc: boolean, port: number): string[] {
  if (app.framework === 'flask') {
    const target = inSrc ? file.replace(/\/__init__\.py$/, '') : moduleName(file);
    const name = app.factory || app.name === 'app' || app.name === 'application' ? '' : `:${app.name}`;
    return ['flask', '--app', `${target}${name}`, 'run', '--port', String(port)];
  }
  const target = `${moduleName(inSrc ? file.slice('src/'.length) : file)}:${app.name}`;
  return ['uvicorn', ...(inSrc ? ['--app-dir', 'src'] : []), ...(app.factory ? ['--factory'] : []), target, '--port', String(port)];
}

function ownPort({ port, envName }: SelfRun, { dir, ctx }: Project): { port: number | null; env: Record<string, string> } {
  if (!envName) return { port, env: {} };
  const own = toPort(parseEnv(readText(path.join(dir, '.env')) ?? '')[envName]);
  if (envName === 'PORT') {
    const known = own ?? ctx.composeFor(dir)?.envPort ?? null;
    if (known) return { port: known, env: toPort(ctx.envVars.PORT) === known ? {} : { PORT: String(known) } };
    return { port, env: port ? keepPort(port, ctx.envVars) : {} };
  }
  const injected = toPort(ctx.envVars[envName]);
  if (injected) return { port: injected, env: {} };
  return own ? { port: own, env: { [envName]: String(own) } } : { port, env: {} };
}

function commandPort(dir: string, ctx: StackContext, docker: DockerHints): number | null {
  const container = ctx.composeFor(dir)?.containerPort ?? null;
  return docker.port ?? (container && container >= FIRST_USER_PORT ? container : null);
}

function dockerHints(dir: string, files: readonly string[]): DockerHints {
  const hints: DockerHints = { file: null, name: null, port: null };
  const name = files.find((file) => file.toLowerCase() === 'dockerfile');
  const lines = name ? (readText(path.join(dir, name)) ?? '').replace(/\\\r?\n/g, ' ').split(/\r?\n/) : [];
  const exposed = lines.flatMap((line) => /^\s*EXPOSE\s+(\d+)/i.exec(line)?.[1] ?? []);
  if (exposed.length === 1) hints.port = userPort(exposed[0]);
  const command = lines.filter((line) => /^\s*(CMD|ENTRYPOINT)\b/i.test(line)).join(' ');
  const words = expandShellVars(command, {})
    .replace(/["'[\],]/g, ' ')
    .split(/\s+/)
    .map((word) => word.replace(/\(\)$/, ''));
  if (!words.some((word) => DOCKER_SERVERS.has(path.posix.basename(word)))) return hints;
  for (const [i, word] of words.entries()) {
    const flag = /^(?:--port|-p|--bind|-b)(?:=(.+))?$/.exec(word);
    if (flag) hints.port = userPort((flag[1] ?? words[i + 1] ?? '').split(':').pop()) ?? hints.port;
    if (word === 'runserver') hints.port = userPort((words[i + 1] ?? '').split(':').pop()) ?? hints.port;
    const target = /^([A-Za-z_][\w.]*):([A-Za-z_]\w*)$/.exec(word);
    const module = target ? target[1]!.replaceAll('.', '/') : word.endsWith('.py') ? word.replace(/^\.\//, '').replace(/\.py$/, '') : null;
    if (!module || hints.file) continue;
    const file = [`${module}.py`, `${module}/__init__.py`, `src/${module}.py`].find((f) => fs.existsSync(path.join(dir, f)));
    if (file) Object.assign(hints, { file, name: target?.[2] ?? null });
  }
  return hints;
}

function userPort(value: string | undefined): number | null {
  const port = toPort(value);
  return port && port >= FIRST_USER_PORT ? port : null;
}

function dependencies(dir: string, files: readonly string[]): (name: string) => boolean {
  const text = files
    .filter((file) => DEPENDENCY_FILE.test(file))
    .map((file) => (readText(path.join(dir, file)) ?? '').replace(/^\s*(?:name|description|keywords)\s*=.*$|#.*$/gm, ''))
    .join('\n');
  return (name) => new RegExp(`(?:^|["'\\s])${name}(?=$|["'\\s\\[<>=~!;,@])`, 'im').test(text);
}

function findRunner(serviceDir: string, files: readonly string[], root: string): Runner {
  const managed = files.includes('pyproject.toml') || files.includes('Pipfile');
  for (let dir = serviceDir; ; dir = path.dirname(dir)) {
    const has = (file: string): boolean => fs.existsSync(path.join(dir, file));
    const pyproject = managed ? (readText(path.join(dir, 'pyproject.toml')) ?? '') : '';
    const tool = !managed
      ? null
      : has('uv.lock') || /^\[+tool\.uv\b/m.test(pyproject)
        ? 'uv'
        : has('poetry.lock') || /^\[tool\.poetry\b/m.test(pyproject)
          ? 'poetry'
          : has('pdm.lock')
            ? 'pdm'
            : has('Pipfile')
              ? 'pipenv'
              : null;
    if (tool) return { prefix: `${tool} run`, modules: true, found: true };
    for (const venv of ['.venv', 'venv']) {
      const python = path.join(dir, venv, IS_WIN ? 'Scripts/python.exe' : 'bin/python');
      if (fs.existsSync(python)) return { prefix: shellPath(slashPath(serviceDir, python)), modules: false, found: true };
    }
    if (dir === root || dir === path.dirname(dir)) break;
  }
  return { prefix: IS_WIN ? 'python' : 'python3', modules: false, found: false };
}

function shellPath(file: string): string {
  return /\s/.test(file) ? JSON.stringify(file) : file;
}
