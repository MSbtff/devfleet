import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, normalizeConfig, parseEnv } from '../src/config.ts';
import { resolveTargets } from '../src/graph.ts';
import { sleep as abortableSleep } from '../src/health.ts';
import { Logger } from '../src/logger.ts';
import { startFleet, type Fleet } from '../src/runner.ts';
import { isPortOpen } from '../src/ports.ts';
import { FAKE, fake, freePort, setup, sleep, tempDir } from './helpers.ts';

async function waitStatus(fleet: Fleet, name: string, status: string, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (fleet.summarize().find((r) => r.name === name)?.status !== status) {
    if (Date.now() > deadline) throw new Error(`${name}이(가) ${status} 상태가 되기를 기다리다 시간 초과`);
    await sleep(50);
  }
}

async function waitPort(port: number, open: boolean, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while ((await isPortOpen(port)) !== open) {
    if (Date.now() > deadline) throw new Error(`포트 ${port}이(가) ${open ? '열리기' : '닫히기'}를 기다리다 시간 초과`);
    await sleep(100);
  }
}

test('숫자 설정이 숫자가 아니거나 범위를 벗어나면 오류로 알린다', () => {
  const bad = normalizeConfig(
    {
      build_concurrency: 0,
      infra: { services: ['db'], timeout: '60s' },
      services: {
        a: { cmd: 'x', port: 7000, stop_timeout: '15s' },
        b: { cmd: 'x', port: 7001, health: { timeout: 0, interval: -1 } },
        c: { cmd: 'x', port: 7002, health: { tcp: 'abc' } },
        d: { cmd: 'x', port: 7003, health: { http: 'localhost:7003/health' } },
      },
    },
    '/p',
  );
  assert.deepEqual(bad.errors, [
    'a: stop_timeout must be a number of seconds (0 or more), e.g. 15.',
    'b: health.timeout must be a number of seconds greater than 0, e.g. 180.',
    'b: health.interval must be a number of seconds greater than 0, e.g. 1.',
    'c: health.tcp must be a port number between 1 and 65535 (or true for the service port).',
    'd: health.http must be an http(s) URL.',
    'infra.timeout must be a number of seconds greater than 0, e.g. 180.',
    'build_concurrency must be a whole number of 1 or more.',
  ]);
  assert.equal(bad.services.a?.stopTimeout, 15);

  const good = normalizeConfig(
    {
      services: {
        a: { cmd: 'x', port: 7000, stop_timeout: 0, health: { tcp: true, interval: 0.5 } },
        b: { cmd: 'x', health: { tcp: '7100', timeout: '30' } },
      },
    },
    '/p',
  );
  assert.deepEqual(good.errors, []);
  assert.equal(good.services.a?.stopTimeout, 0);
  assert.deepEqual(good.services.a?.health, { type: 'tcp', port: 7000, timeout: 180, interval: 0.5 });
  assert.deepEqual(good.services.b?.health, { type: 'tcp', port: 7100, timeout: 30, interval: 1 });
});

test('로그 파일 경로를 벗어나거나 제어 명령으로 부를 수 없는 서비스 이름을 막는다', () => {
  const bad = normalizeConfig(
    {
      infra: { services: ['db'] },
      services: { 'apps/api': { cmd: 'x' }, 'my api': { cmd: 'x' }, '..': { cmd: 'x' }, infra: { cmd: 'x' } },
    },
    '/p',
  );
  assert.deepEqual(bad.errors, [
    'apps/api: service names may use only letters, digits, and . _ - @ + (no spaces or slashes).',
    'my api: service names may use only letters, digits, and . _ - @ + (no spaces or slashes).',
    '..: service names may use only letters, digits, and . _ - @ + (no spaces or slashes).',
    'infra: this name is taken by the infra containers; rename the service.',
  ]);
  const good = normalizeConfig({ services: { 'account-api': { cmd: 'x' }, menu_v2: { cmd: 'x' }, 결제: { cmd: 'x' }, infra: { cmd: 'x' } } }, '/p');
  assert.deepEqual(good.errors, []);
});

test('.env: 따옴표 값 뒤의 주석을 떼어 낸다', () => {
  assert.deepEqual(parseEnv(`A="two words" # 주석\nB='raw' # 주석\nC="has # inside"\nD="a" "b"`), {
    A: 'two words',
    B: 'raw',
    C: 'has # inside',
    D: '"a" "b"',
  });
});

test('.env: 큰따옴표 안의 이스케이프를 한 번만 풀고, 모르는 이스케이프는 그대로 둔다', () => {
  assert.deepEqual(parseEnv('A="x\\\\ny"\nB="a\\\\"\nC="1\\n2"\nD="C:\\path"'), {
    A: 'x\\ny',
    B: 'a\\',
    C: '1\n2',
    D: 'C:\\path',
  });
});

test('잘못된 타입의 설정 값은 다른 값으로 바뀌지 않고 오류로 알린다', () => {
  const config = normalizeConfig(
    {
      build_concurrency: true,
      env: ['A=1'],
      log_dir: { a: 1 },
      infra: { stop_on_exit: 'false' },
      services: {
        a: { cmd: 'x', port: true, max_restarts: '', env: { B: { c: 1 } } },
        b: { cmd: { run: 'x' }, dir: ['b'], env_file: true },
        c: { jar: true },
        d: { cmd: 'x', java_opts: '-Xmx1g' },
        e: { cmd: 'x', stop_timeout: 1e10, health: { http: 'http://', interval: 3e6 } },
      },
    },
    '/p',
  );
  assert.deepEqual(config.errors, [
    'a: port must be an integer between 1 and 65535.',
    'a: env.B must be a single value, not a list or mapping.',
    'a: max_restarts must be a whole number of 0 or more.',
    'b: cmd must be a shell command.',
    'b: dir must be a folder path.',
    'b: env_file must be a file path.',
    'c: jar must be a jar path, e.g. build/libs/*.jar.',
    'd: java_opts only applies to jar services; put JVM options in cmd instead.',
    'e: health.interval is too long; use at most 2147483 seconds (about 24 days).',
    'e: health.http must be an http(s) URL.',
    'e: stop_timeout is too long; use at most 2147483 seconds (about 24 days).',
    'infra.stop_on_exit must be true or false.',
    'env must be a "KEY: value" mapping.',
    'log_dir must be a folder path.',
    'build_concurrency must be a whole number of 1 or more.',
  ]);
  assert.equal(config.infra?.stopOnExit, false);
  assert.equal(config.services.a?.port, null);
  assert.equal(config.logDir, path.resolve('/p', '.devfleet/logs'));
});

test('health: tcp와 http를 함께 쓰거나 포트 없이 tcp를 쓰면 이유를 알려 준다', () => {
  const config = normalizeConfig(
    { services: { a: { cmd: 'x', health: 'tcp' }, b: { cmd: 'x', health: { http: 'http://127.0.0.1/', tcp: 9000 } } } },
    '/p',
  );
  assert.deepEqual(config.errors, [
    'a: health: tcp needs a port; set port, or use health: { tcp: <port> }.',
    'b: use either health.http or health.tcp, not both.',
  ]);
});

test('알 수 없는 설정 키는 오류로 알리고 비슷한 키를 제안하며, x- 키는 허용한다', () => {
  const config = normalizeConfig(
    {
      'x-common': { anything: 1 },
      service: {},
      infra: { compose: 'a.yaml' },
      services: {
        a: { cmd: 'x', depend_on: ['b'], command: 'y', 'x-note': 'ok', health: { url: 'http://a/' }, build: { cmd: 'b', dirr: 'x' } },
      },
    },
    '/p',
  );
  assert.deepEqual(config.errors, [
    'unknown setting "service" (did you mean "services"?).',
    'a: unknown setting "depend_on" (did you mean "depends_on"?).',
    'a: unknown setting "command" (did you mean "cmd"?).',
    'a: unknown setting "build.dirr" (did you mean "build.dir"?).',
    'a: unknown setting "health.url".',
    'unknown setting "infra.compose".',
  ]);
});

test('constructor 같은 이름이 서비스나 그룹 조회를 속이지 않는다', () => {
  const config = normalizeConfig(
    { services: { a: { cmd: 'x', depends_on: ['constructor'] }, b: { cmd: 'x' } }, groups: { toString: ['b'] } },
    '/p',
  );
  assert.deepEqual(config.errors, ["a: depends_on refers to undefined service 'constructor'."]);
  const ok = normalizeConfig({ services: { b: { cmd: 'x' } }, groups: { toString: ['b'] } }, '/p');
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(resolveTargets(ok, ['toString']), ['b']);
  assert.throws(() => resolveTargets(ok, ['hasOwnProperty']), /Unknown service or group: hasOwnProperty/);
});

test('YAML 병합 키(<<)로 공통 설정을 여러 서비스에 나눠 쓸 수 있다', (t) => {
  const dir = tempDir('devfleet-merge-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'devfleet.yaml');
  fs.writeFileSync(
    file,
    'x-spring: &spring\n  restart: on-failure\n  stop_timeout: 30\nservices:\n  a:\n    <<: *spring\n    cmd: ./a\n  b:\n    <<: *spring\n    cmd: ./b\n    restart: no\n',
  );
  const config = loadConfig(file);
  assert.deepEqual(config.errors, []);
  assert.equal(config.services.a?.restart, 'on-failure');
  assert.equal(config.services.a?.stopTimeout, 30);
  assert.equal(config.services.b?.restart, 'no');
  assert.equal(config.services.b?.stopTimeout, 30);
});

test('sleep: 이미 취소된 신호면 바로 끝나고, 끝난 뒤에는 abort 리스너를 남기지 않는다', async () => {
  const done = new AbortController();
  done.abort();
  const started = Date.now();
  await abortableSleep(5000, done.signal);
  assert.ok(Date.now() - started < 100);

  const live = new AbortController();
  for (let i = 0; i < 20; i += 1) await abortableSleep(1, live.signal);
  assert.equal(getEventListeners(live.signal, 'abort').length, 0);
});

test('dumpTail: 화면에 이미 보이는 서비스라도 다른 터미널에는 마지막 로그를 보낸다', () => {
  const out = new PassThrough();
  let local = '';
  out.on('data', (c) => (local += c));
  const logger = new Logger({ out, color: false, names: ['api'] });
  logger.line('api', 'boom: fatal error');
  const remote: string[] = [];
  logger.subscribe((text) => remote.push(text));
  logger.dumpTail('api');
  assert.deepEqual(remote, ['── last 1 lines of api ──', 'api │ boom: fatal error']);
  assert.equal((local.match(/boom: fatal error/g) ?? []).length, 1, '로컬 화면에는 두 번 찍지 않는다');

  const quiet = new Logger({ out, color: false, names: ['api'], quiet: true });
  quiet.line('api', 'second failure');
  const remoteQuiet: string[] = [];
  quiet.subscribe((text) => remoteQuiet.push(text));
  quiet.dumpTail('api');
  assert.deepEqual(remoteQuiet, ['── last 1 lines of api ──', 'api │ second failure']);
});

test('stop으로 멈춘 서비스 자리에 IDE 등으로 띄운 프로세스는 전체 종료 때 건드리지 않는다', async () => {
  const port = await freePort();
  const { config, out, output } = setup({ services: { api: { cmd: fake(`--port=${port}`), port } } });
  const fleet = startFleet(config, [], { out, color: false, quiet: true });
  const ide = { child: null as ReturnType<typeof spawn> | null };
  try {
    await fleet.ready;
    assert.deepEqual(await fleet.stopServices(['api']), { ok: true });
    await waitPort(port, false);
    ide.child = spawn(process.execPath, [FAKE, `--port=${port}`], { stdio: 'ignore' });
    await waitPort(port, true);
    await fleet.stop();
    assert.equal(await isPortOpen(port), true, 'IDE에서 띄운 프로세스는 살아 있어야 한다');
    assert.equal(ide.child.exitCode, null);
    assert.doesNotMatch(output(), /left on port/);
  } finally {
    await fleet.stop();
    ide.child?.kill('SIGKILL');
  }
});

test('자동 재시작으로 뜨는 중인 서비스도 stop 요청이 헬스체크를 기다리지 않고 멈춘다', async () => {
  const port = await freePort();
  const { config, out, output } = setup({
    services: { flaky: { cmd: fake(`--port=${port} --crash-after-ready=1500`), port, restart: 'on-failure' } },
  });
  const fleet = startFleet(config, [], { out, color: false, quiet: true, restartDelayMs: 50 });
  try {
    await fleet.ready;
    config.services.flaky!.cmd = fake(`--port=${port} --delay=60000`);
    await waitStatus(fleet, 'flaky', 'starting');
    const started = Date.now();
    assert.deepEqual(await fleet.stopServices(['flaky']), { ok: true });
    assert.ok(Date.now() - started < 5000, `헬스체크 제한 시간까지 기다리지 않아야 한다 (실제 ${Date.now() - started}ms)`);
    assert.equal(fleet.summarize()[0]?.status, 'stopped');
    assert.equal((output().match(/flaky starting:/g) ?? []).length, 2);
  } finally {
    await fleet.stop();
  }
});
