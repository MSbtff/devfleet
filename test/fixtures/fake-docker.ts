import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

interface Container {
  id: string;
  pid: number;
  state: string;
  root?: string;
}

const dir = process.env.FAKE_DOCKER_DIR!;
const args = process.argv.slice(2);
const file = path.join(dir, 'containers.json');
const load = (): Record<string, Container> => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
const save = (containers: Record<string, Container>) => fs.writeFileSync(file, JSON.stringify(containers));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const running = (c: Container | undefined) => c?.state === 'running' && alive(c.pid);

fs.appendFileSync(path.join(dir, 'calls.log'), `${args.join(' ')}\n`);

function stop(names: string[]): void {
  const containers = load();
  for (const name of names) {
    const container = containers[name];
    if (!container) continue;
    if (alive(container.pid)) process.kill(container.pid, 'SIGKILL');
    container.state = 'exited';
  }
  save(containers);
}

if (args[0] === 'ps') {
  const root = /^label=devfleet\.root=(.*)$/.exec(args[args.indexOf('--filter') + 1] ?? '')?.[1];
  for (const [name, c] of Object.entries(load())) if (running(c) && c.root === root) console.log(`${c.id}\t${name}`);
} else if (args[0] === 'stop') {
  const ids = args.slice(1);
  stop(Object.entries(load()).filter(([, c]) => ids.includes(c.id)).map(([name]) => name));
} else {
  const files = args.flatMap((a, i) => (args[i - 1] === '-f' && args[i - 2] !== 'logs' ? [a] : []));
  const last = files.lastIndexOf(files.at(-1)!);
  const rest = args.slice(1 + (last + 1) * 2);
  const name = rest.at(-1)!;
  const project = JSON.parse(fs.readFileSync(files[0]!, 'utf8'));
  if (rest[0] === 'config') console.log(JSON.stringify(project));
  else if (rest[0] === 'stop') stop([name]);
  else if (rest[0] === 'ps') {
    const c = load()[name];
    if (c) console.log(JSON.stringify({ Service: name, State: running(c) ? 'running' : c.state === 'restarting' ? c.state : 'exited', Health: '', ExitCode: 7 }));
  } else if (rest[0] === 'up') {
    if (project.services[name]['x-broken']) {
      console.error('no such image');
      process.exit(1);
    }
    const containers = load();
    if (!running(containers[name])) {
      const log = fs.openSync(path.join(dir, `${name}.log`), 'w');
      const service = fileURLToPath(new URL('./fake-service.ts', import.meta.url));
      const child = spawn(process.execPath, [service, ...project.services[name]['x-args']], { detached: true, stdio: ['ignore', log, log] });
      child.unref();
      const root = JSON.parse(fs.readFileSync(files.at(-1)!, 'utf8')).services[name].labels['devfleet.root'];
      containers[name] = { id: `id-${name}`, pid: child.pid!, state: 'running', root };
      save(containers);
    }
    console.error(` Container ${name} Started`);
  } else if (rest[0] === 'logs') {
    const log = path.join(dir, `${name}.log`);
    let position = 0;
    const timer = setInterval(() => {
      const text = fs.readFileSync(log, 'utf8');
      process.stdout.write(text.slice(position));
      position = text.length;
      if (!running(load()[name])) clearInterval(timer);
    }, 50);
  }
}
