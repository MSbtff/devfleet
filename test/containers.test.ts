import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildOverride, containerHost, overrideFile, resolveLocal } from '../src/containers.ts';
import { normalizeConfig } from '../src/config.ts';
import { detectProject, renderConfig } from '../src/init.ts';
import { isPortOpen, isPortServing } from '../src/ports.ts';
import { startFleet, type Fleet, type UpOptions } from '../src/runner.ts';
import { CLI, fake, freePort, IS_WIN, setup, sleep, tempDir, write } from './helpers.ts';

const skip = IS_WIN;
const FAKE_DOCKER = fileURLToPath(new URL('./fixtures/fake-docker.ts', import.meta.url));

const compose = {
  services: {
    eureka: { environment: { PORT: '8761' }, networks: { default: null }, ports: [{ target: 8761, published: '8761' }] },
    account: { environment: { EUREKA_ZONE: 'http://eureka:8761/eureka' }, networks: { default: null, back: null }, ports: [{ target: 7071, published: '7071' }] },
    menus: { environment: { EUREKA_ZONE: 'http://eureka:8761/eureka', NOTE: 'my-account' }, ports: [{ target: 80, published: '9000' }] },
    gateway: { depends_on: { account: {} }, ports: [{ target: 80, published: '7070' }] },
  },
};
const config = normalizeConfig(
  {
    services: {
      eureka: { cmd: 'x', port: 8761, container: 'eureka' },
      account: { cmd: 'x', port: 7071, container: 'account', depends_on: ['eureka'] },
      menus: { cmd: 'x', port: 7072, container: 'menus' },
      gateway: { cmd: 'x', port: 7070, container: 'gateway' },
      tool: { cmd: 'x' },
    },
    groups: { core: ['eureka', 'account'] },
  },
  '/p',
);

test('container 설정: Compose 서비스 이름만 받고, 겹치거나 infra에도 있으면 오류', () => {
  assert.deepEqual(config.errors, []);
  assert.equal(config.services.account?.container, 'account');
  assert.equal(config.services.tool?.container, null);
  const bad = normalizeConfig(
    { infra: { services: ['db'] }, services: { a: { cmd: 'x', container: 'a b' }, b: { cmd: 'x', container: 'db' }, c: { cmd: 'x', container: 'app' }, d: { cmd: 'x', container: 'app' } } },
    '/p',
  );
  assert.deepEqual(bad.errors, [
    'a: container must be the name of a service in the Compose file.',
    'b: container db is also listed in infra.services; list it in one place.',
    'd: container app is already used by c.',
  ]);
});

test('--local: 그룹도 받고, 띄울 서비스가 아니거나 container가 하나도 없으면 이유를 알려 준다', () => {
  const all = Object.keys(config.services);
  assert.deepEqual([...resolveLocal(config, all, ['core'])], ['eureka', 'account']);
  assert.throws(() => resolveLocal(config, ['eureka'], ['menus']), /--local: not among the services to start: menus/);
  assert.throws(() => resolveLocal(config, all, ['ghost']), /Unknown service or group: ghost/);
  assert.throws(() => resolveLocal(normalizeConfig({ services: { a: { cmd: 'x' } } }, '/p'), ['a'], ['a']), /--local needs services that can run in a container/);
});

test('buildOverride: 컨테이너와 로컬 서비스가 서로를 찾을 주소를 만들고, 로컬 대상이 바뀌어도 관계없는 컨테이너 설정은 그대로다', () => {
  const { file, localEnv } = buildOverride(config, compose, new Set(['account']));
  assert.deepEqual(Object.keys(file.services), ['eureka', 'menus', 'gateway']);
  assert.deepEqual(file.services.menus, {
    labels: { 'devfleet.root': config.root },
    environment: { EUREKA_INSTANCE_HOSTNAME: 'menus.localhost', EUREKA_INSTANCE_PREFER_IP_ADDRESS: 'false' },
    ports: ['127.0.0.1:7072:80'],
    networks: { default: { aliases: ['menus.localhost'] } },
    extra_hosts: ['devfleet-host.localhost:host-gateway'],
  });
  assert.deepEqual(file.services.gateway?.extra_hosts, ['devfleet-host.localhost:host-gateway', 'account:host-gateway'], 'depends_on에 있는 이름은 로컬로 보낸다');
  assert.deepEqual(localEnv, { EUREKA_INSTANCE_HOSTNAME: 'devfleet-host.localhost', EUREKA_INSTANCE_PREFER_IP_ADDRESS: 'false' });

  const other = buildOverride(config, compose, new Set(['eureka', 'gateway']));
  assert.deepEqual(Object.keys((other.file.services.account?.networks ?? {}) as object), ['default', 'back']);
  assert.deepEqual(other.file.services.menus?.extra_hosts, ['devfleet-host.localhost:host-gateway', 'eureka:host-gateway'], '환경 변수에 있는 이름도 로컬로 보낸다');
  assert.deepEqual(buildOverride(config, compose, new Set(['gateway'])).file.services.menus, file.services.menus);
});

test('buildOverride: 게시한 포트가 컨테이너 포트와 다르면 알리고, Eureka가 없으면 관련 변수를 넣지 않는다', () => {
  assert.deepEqual(buildOverride(config, compose, new Set()).warnings.map(([name]) => name), ['gateway']);
  const plain = normalizeConfig({ services: { web: { cmd: 'x', port: 3000, container: 'web' }, api: { cmd: 'x', container: 'api' } } }, '/p');
  const { file, localEnv } = buildOverride(plain, { services: { web: {}, api: { network_mode: 'host' } } }, new Set());
  assert.deepEqual(localEnv, {});
  assert.deepEqual(file.services.web?.environment, {});
  assert.deepEqual(file.services.web?.ports, ['127.0.0.1:3000:3000']);
  assert.equal(file.services.api?.networks, undefined);
  assert.equal(file.services.api?.extra_hosts, undefined);
  assert.throws(() => buildOverride(plain, { services: { web: {} } }, new Set()), /not in the Compose file: api \(container of api\)/);
  assert.equal(containerHost('My_App'), 'my-app.localhost');
});

test('init: Compose에서 빌드하는 서비스에 container를 채운다', () => {
  const root = tempDir();
  write(root, 'api/package.json', JSON.stringify({ scripts: { dev: 'node server.js' } }));
  write(root, 'api/server.js', '');
  write(root, 'worker/package.json', JSON.stringify({ scripts: { dev: 'node server.js' } }));
  write(root, 'worker/server.js', '');
  write(root, 'docker-compose.yml', 'services:\n  api-app: { build: ./api, ports: ["3000:3000"] }\n');
  const text = renderConfig(detectProject(root, { useDocker: false }));
  assert.match(text, /^infra:\n {2}compose_file: docker-compose\.yml\n {2}services: \[\]/m);
  assert.match(text, /^ {2}api-app:[\s\S]*?^ {4}container: api-app$/m);
  assert.equal(text.match(/^ {4}container:/gm)?.length, 1);
});

test('isPortServing: 연결을 받자마자 끊는 프록시는 준비된 것으로 보지 않는다', async () => {
  const proxy = net.createServer((socket) => socket.destroy());
  const app = http.createServer((_, res) => res.end('ok'));
  await Promise.all([proxy, app].map((s) => new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))));
  const port = (s: net.Server) => (s.address() as net.AddressInfo).port;
  try {
    assert.equal(await isPortOpen(port(proxy)), true);
    assert.equal(await isPortServing(port(proxy)), false);
    assert.equal(await isPortServing(port(app)), true);
    assert.equal(await isPortServing(await freePort()), false);
  } finally {
    proxy.close();
    app.close();
  }
});

const dockers: string[] = [];
after(() => {
  for (const dir of dockers) {
    const file = path.join(dir, 'containers.json');
    if (!fs.existsSync(file)) continue;
    for (const { pid } of Object.values(JSON.parse(fs.readFileSync(file, 'utf8'))) as { pid: number }[]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
      }
    }
  }
});

async function project() {
  const [db, api, web] = await Promise.all([freePort(), freePort(), freePort()]);
  const dir = tempDir('devfleet-docker-');
  dockers.push(dir);
  fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_DOCKER}" "$@"\n`, { mode: 0o755 });
  process.env.FAKE_DOCKER_DIR = dir;
  if (!process.env.PATH!.startsWith(dir)) process.env.PATH = `${dir}${path.delimiter}${process.env.PATH}`;
  const root = tempDir();
  const service = (port: number, extra: object = {}) => ({
    'x-args': [`--port=${port}`, '--print-env=IN_CONTAINER'],
    environment: { EUREKA_ZONE: 'x' },
    ports: [{ target: port, published: String(port) }],
    ...extra,
  });
  const services = { db: service(db), api: service(api), web: service(web) };
  const saveCompose = () => write(root, 'compose.yaml', JSON.stringify({ services }));
  saveCompose();
  const raw = {
    services: {
      db: { cmd: fake(`--port=${db}`), port: db, container: 'db', health: { tcp: true, interval: 0.1 } },
      api: { cmd: fake(`--port=${api} --print-env=EUREKA_INSTANCE_HOSTNAME`), port: api, container: 'api', depends_on: ['db'], health: { tcp: true, interval: 0.1 }, build: 'echo building api', watch: false },
      web: { cmd: fake(`--port=${web}`), port: web, container: 'web', depends_on: ['api'], health: { http: `http://127.0.0.1:${web}/`, interval: 0.1 }, build: 'echo building web' },
    },
  };
  const calls = () => fs.readFileSync(path.join(dir, 'calls.log'), 'utf8');
  const setState = (name: string, state: string) => {
    const file = path.join(dir, 'containers.json');
    const containers = JSON.parse(fs.readFileSync(file, 'utf8'));
    containers[name].state = state;
    fs.writeFileSync(file, JSON.stringify(containers));
  };
  const up = (names: string[], options: UpOptions): { fleet: Fleet; output: () => string } => {
    const { config: cfg, out, output } = setup(raw, root);
    return { fleet: startFleet(cfg, names, { out, color: false, ...options }), output };
  };
  return { root, ports: { db, api, web }, services, saveCompose, calls, setState, up, raw };
}

const statuses = (fleet: Fleet) => fleet.summarize().map((r) => [r.name, r.status, r.container ?? null]);

async function until(check: () => boolean, what: () => string): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) await sleep(50);
  assert.ok(check(), what());
}

test('up --local: 지정한 서비스만 소스로 띄우고 나머지는 컨테이너로 띄우며, 끝나도 컨테이너는 남긴다', { skip }, async () => {
  const p = await project();
  const { fleet, output } = p.up([], { local: ['api'] });
  try {
    await fleet.ready;
    assert.deepEqual(statuses(fleet), [['db', 'ready', 'db'], ['api', 'ready', null], ['web', 'ready', 'web']], output());
    const log = output();
    assert.ok(log.indexOf('✔ db ready') < log.indexOf('api starting:'), log);
    assert.ok(log.indexOf('✔ api ready') < log.indexOf('web starting container'), log);
    assert.match(log, /building api/);
    assert.doesNotMatch(log, /building web/, '컨테이너로 띄우는 서비스는 빌드하지 않는다');
    assert.match(log, /env EUREKA_INSTANCE_HOSTNAME=devfleet-host\.localhost/);
    await until(() => /web +│ listening/.test(output()), output);
  } finally {
    await fleet.stop();
  }
  assert.match(output(), /leaving containers running: db, web \(stop them with: devfleet down\)/);
  assert.deepEqual([await isPortOpen(p.ports.db), await isPortOpen(p.ports.api), await isPortOpen(p.ports.web)], [true, false, true]);

  const next = p.up([], { local: ['web'] });
  try {
    await next.fleet.ready;
    assert.deepEqual(statuses(next.fleet), [['db', 'ready', 'db'], ['api', 'ready', 'api'], ['web', 'ready', null]], next.output());
    assert.match(next.output(), /stopping web: left in containers by an earlier devfleet up --local/);
  } finally {
    await next.fleet.stop({ force: true });
  }

  const plain = p.up([], {});
  try {
    await plain.fleet.ready;
    assert.deepEqual(statuses(plain.fleet), [['db', 'ready', null], ['api', 'ready', null], ['web', 'ready', null]], plain.output());
  } finally {
    await plain.fleet.stop();
  }
  for (const port of Object.values(p.ports)) assert.equal(await isPortOpen(port), false);
});

test('up --local: 컨테이너도 stop과 restart로 다루고, 스스로 멈추면 crashed로 알리며, stopInfra면 함께 멈춘다', { skip }, async () => {
  const p = await project();
  const { fleet, output } = p.up([], { local: ['api'], stopInfra: true });
  try {
    await fleet.ready;
    assert.deepEqual(await fleet.stopServices(['web']), { ok: true });
    assert.equal(await isPortOpen(p.ports.web), false);
    assert.equal(fleet.summarize()[2]?.status, 'stopped');
    assert.deepEqual(await fleet.restart(['web']), { ok: true });
    assert.equal(fleet.summarize()[2]?.status, 'ready');
    assert.doesNotMatch(output(), /building web/);

    const follows = () => p.calls().match(/logs -f .* db$/gm)?.length ?? 0;
    const before = follows();
    const checks = () => p.calls().match(/ ps --all .* db$/gm)?.length ?? 0;
    const checked = checks();
    p.setState('db', 'restarting');
    await until(() => checks() > checked + 1, output);
    assert.equal(fleet.summarize()[0]?.status, 'ready', 'Docker가 다시 띄우는 동안은 crashed가 아니다');
    p.setState('db', 'running');
    await until(() => follows() > before, output);
    assert.equal(fleet.summarize()[0]?.status, 'ready');

    spawnSync('docker', ['stop', 'id-db']);
    await until(() => fleet.summarize()[0]?.status === 'crashed', output);
    assert.match(output(), /✖ db container stopped \(code 7\)/);
  } finally {
    await fleet.stop();
  }
  for (const port of Object.values(p.ports)) assert.equal(await isPortOpen(port), false);
});

test('up --local: 컨테이너를 띄우지 못하면 실패로 보고 의존 서비스를 건너뛰며, Compose에 없는 이름이면 아무것도 띄우지 않는다', { skip }, async () => {
  const p = await project();
  Object.assign(p.services.db, { 'x-broken': true });
  p.saveCompose();
  const broken = p.up([], { local: ['api'] });
  try {
    await broken.fleet.ready;
    assert.deepEqual(statuses(broken.fleet).map((r) => r[1]), ['failed', 'skipped', 'skipped']);
    assert.match(broken.output(), /db +│ no such image/);
    assert.match(broken.output(), /✖ db docker compose up failed/);
  } finally {
    await broken.fleet.stop();
  }
  assert.doesNotMatch(broken.output(), /leaving containers running/);

  delete (p.services as Partial<typeof p.services>).web;
  p.saveCompose();
  const missing = p.up([], { local: ['api'] });
  try {
    await missing.fleet.ready;
    assert.deepEqual(statuses(missing.fleet).map((r) => r[1]), ['skipped', 'skipped', 'skipped']);
    assert.match(missing.output(), /could not prepare the containers: not in the Compose file: web \(container of web\)/);
  } finally {
    await missing.fleet.stop();
  }
});

test('CLI: --dry-run은 컨테이너로 띄울 서비스를 보여주고, down은 남은 컨테이너를 멈춘다', { skip }, async () => {
  const p = await project();
  write(p.root, 'devfleet.yaml', JSON.stringify(p.raw));
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: p.root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  const plan = run('up', '--local', 'api', '--dry-run');
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /  db\n    container: db\n    ready when: tcp:\d+\n/);
  assert.match(plan.stdout, /  api ← db\n    build: echo building api/);
  assert.equal(run('up', '--local').status, 1);
  assert.match(run('up', 'db', '--local', 'web').stderr, /not among the services to start: web/);
  assert.equal(fs.existsSync(overrideFile(p.root)), false);

  const { fleet } = p.up([], { local: ['api'] });
  await fleet.ready;
  await fleet.stop();
  const down = run('down');
  assert.equal(down.status, 0, down.stderr);
  assert.match(down.stdout, /Stopping the service containers: db, web/);
  for (const port of Object.values(p.ports)) assert.equal(await isPortOpen(port), false);
  assert.equal(run('down').status, 1, '더 멈출 것이 없으면 전처럼 알린다');
});
