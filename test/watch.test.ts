import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeConfig } from '../src/config.ts';
import { startFleet, type Fleet } from '../src/runner.ts';
import { changedFiles, takeSnapshot } from '../src/watch.ts';
import { fake, freePort, IS_WIN, setup, sleep, tempDir } from './helpers.ts';

async function until(check: () => boolean, what: string, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`시간 초과: ${what}`);
    await sleep(25);
  }
}

function write(root: string, file: string, text = `${Math.random()}`): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

const row = (fleet: Fleet, name: string) => fleet.summarize().find((r) => r.name === name);
const builds = (root: string) => {
  const file = path.join(root, 'builds.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0;
};
const BUILD = IS_WIN
  ? 'echo x>> ..\\builds.log && if exist ..\\broken exit 1'
  : 'echo x >> ../builds.log && test ! -e ../broken';
const wait = (ms: number) => `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, ${ms})"`;
const restarted = (fleet: Fleet, name: string, before: number | null | undefined) =>
  until(() => row(fleet, name)?.status === 'ready' && row(fleet, name)?.pid !== before, `${name} 재시작`);

test('watch 설정: build가 있으면 기본으로 감시하고, 경로는 서비스 폴더 기준이다', () => {
  const config = normalizeConfig(
    {
      services: {
        built: { dir: 'built', build: 'make', cmd: 'x' },
        plain: { cmd: 'x' },
        on: { dir: 'on', cmd: 'x', watch: true },
        off: { build: 'make', cmd: 'x', watch: false },
        list: { dir: 'list', cmd: 'x', watch: ['src', '../common/src'] },
        one: { dir: 'one', cmd: 'x', watch: 'lib' },
      },
    },
    '/p',
  );
  assert.deepEqual(config.errors, []);
  const watch = (name: string) => config.services[name]?.watch;
  assert.equal(watch('built')?.paths[0], path.resolve('/p/built/src'));
  assert.equal(watch('built')?.explicit, false);
  assert.equal(watch('plain'), null);
  assert.equal(watch('on')?.paths[0], path.resolve('/p/on/src'));
  assert.equal(watch('off'), null);
  assert.deepEqual(watch('list'), { paths: [path.resolve('/p/list/src'), path.resolve('/p/common/src')], explicit: true });
  assert.deepEqual(watch('one'), { paths: [path.resolve('/p/one/lib')], explicit: true });

  const bad = normalizeConfig({ services: { a: { cmd: 'x', watch: [1] }, b: { cmd: 'x', watch: { src: 1 } } } }, '/p');
  assert.equal(bad.errors.filter((e) => /watch must be true, false, or a list of paths/.test(e)).length, 2);
});

test('takeSnapshot: 빌드 결과물과 숨김 파일은 빼고, src 안의 build 패키지는 본다', () => {
  const root = tempDir();
  for (const file of [
    'src/main/java/com/x/build/Task.java',
    'src/main/generated/QUser.java',
    'src/.Main.java.swp',
    'src/Main.java~',
    'build/libs/app.jar',
    'node_modules/a/index.js',
    '.git/HEAD',
    'app.log',
    'pom.xml',
  ]) {
    write(root, file);
  }
  const files = takeSnapshot([root, path.join(root, 'missing')], root);
  assert.deepEqual(
    [...files.keys()].map((f) => path.relative(root, f)).sort(),
    ['pom.xml', path.join('src', 'main', 'java', 'com', 'x', 'build', 'Task.java')],
  );

  fs.rmSync(path.join(root, 'pom.xml'));
  write(root, 'src/New.java');
  const changed = changedFiles(files, takeSnapshot([root], root));
  assert.deepEqual(changed.map((f) => path.basename(f)).sort(), ['New.java', 'pom.xml']);
});

test('--watch: 바뀐 서비스만 한 번 빌드해 재시작하고, 빌드가 실패하면 실행 중인 프로세스를 둔다', async () => {
  const [pa, pb] = await Promise.all([freePort(), freePort()]);
  const { config, out, output, root } = setup({
    services: {
      a: { dir: 'a', build: BUILD, cmd: fake(`--port=${pa}`), port: pa, health: { tcp: true, interval: 0.1 } },
      b: { dir: 'b', cmd: fake(`--port=${pb}`), port: pb, depends_on: ['a'], health: { tcp: true, interval: 0.1 } },
    },
  });
  write(root, 'a/src/Main.java');
  write(root, 'b/src/Main.java');
  const fleet = startFleet(config, [], { out, color: false, watch: true, watchIntervalMs: 100 });
  try {
    await fleet.ready;
    assert.deepEqual(fleet.watching(), ['a']);
    const [a, b] = [row(fleet, 'a')?.pid, row(fleet, 'b')?.pid];

    write(root, 'b/src/Main.java');
    for (let i = 0; i < 4; i++) {
      write(root, 'a/src/Main.java', 'x'.repeat(i + 1));
      await sleep(40);
    }
    await restarted(fleet, 'a', a);
    await sleep(600);
    assert.equal(builds(root), 2, '연속 저장은 한 번만 빌드한다');
    assert.equal(row(fleet, 'b')?.pid, b);
    assert.match(output(), /a src[\\/]Main\.java changed; rebuilding/);

    const kept = row(fleet, 'a')?.pid;
    write(root, 'broken');
    write(root, 'a/src/Main.java');
    await until(() => /the build failed, so the running process is kept/.test(output()), '빌드 실패');
    assert.equal(row(fleet, 'a')?.pid, kept);

    fs.rmSync(path.join(root, 'broken'));
    write(root, 'a/src/Other.java');
    await restarted(fleet, 'a', kept);
  } finally {
    await fleet.stop();
  }
});

test('--watch: 빌드나 헬스 체크 중에 또 바뀌면 끝까지 기다리지 않고 새 코드로 다시 한다', async () => {
  const port = await freePort();
  const { config, out, root } = setup({
    services: {
      a: {
        dir: 'a',
        build: `${wait(500)} && ${BUILD}`,
        cmd: IS_WIN
          ? `if exist ..\\hang (${wait(60_000)}) else (${fake(`--port=${port}`)})`
          : `if [ -e ../hang ]; then exec sleep 60; else ${fake(`--port=${port}`)}; fi`,
        port,
        health: { tcp: true, interval: 0.1, timeout: 60 },
      },
    },
  });
  write(root, 'a/src/Main.java');
  const fleet = startFleet(config, [], { out, color: false, watch: true, watchIntervalMs: 50 });
  try {
    await fleet.ready;
    const before = row(fleet, 'a')?.pid;
    write(root, 'hang');
    write(root, 'a/src/Main.java');
    await until(() => row(fleet, 'a')?.status === 'starting', '헬스 체크 대기');
    const hung = row(fleet, 'a')?.pid;
    assert.notEqual(hung, before);

    fs.rmSync(path.join(root, 'hang'));
    write(root, 'a/src/Main.java', 'fixed');
    await restarted(fleet, 'a', hung);
    assert.equal(builds(root), 3);

    const fixed = row(fleet, 'a')?.pid;
    write(root, 'a/src/Main.java', 'first edit');
    await sleep(350);
    write(root, 'a/src/Main.java', 'second, longer edit');
    await restarted(fleet, 'a', fixed);
    const last = row(fleet, 'a')?.pid;
    await sleep(800);
    assert.equal(builds(root), 5);
    assert.equal(row(fleet, 'a')?.pid, last, '마지막 코드로 한 번만 재시작한다');
  } finally {
    await fleet.stop();
  }
});

test('--watch: 첫 빌드가 깨져도 기다렸다가, 고치면 건너뛴 의존 서비스까지 띄운다', async () => {
  const [pa, pb] = await Promise.all([freePort(), freePort()]);
  const { config, out, root } = setup({
    services: {
      a: { dir: 'a', build: BUILD, cmd: fake(`--port=${pa}`), port: pa },
      b: { cmd: fake(`--port=${pb}`), port: pb, depends_on: ['a'] },
    },
  });
  write(root, 'a/src/Main.java');
  write(root, 'broken');
  const fleet = startFleet(config, [], { out, color: false, watch: true, watchIntervalMs: 50 });
  let ended = false;
  void fleet.allExited.then(() => (ended = true));
  try {
    await fleet.ready;
    assert.deepEqual([row(fleet, 'a')?.status, row(fleet, 'b')?.status], ['failed', 'skipped']);
    await sleep(200);
    assert.equal(ended, false);

    fs.rmSync(path.join(root, 'broken'));
    write(root, 'a/src/Main.java', 'fixed');
    await until(() => row(fleet, 'b')?.status === 'ready', 'b 시작');
    assert.equal(row(fleet, 'a')?.status, 'ready');
  } finally {
    await fleet.stop();
  }
});

test('--watch: build가 없는 서비스는 watch를 적으면 재시작하고, stop으로 멈춘 서비스는 다시 띄우지 않는다', async () => {
  const port = await freePort();
  const { config, out, output, root } = setup({
    services: { a: { dir: 'a', cmd: fake(`--port=${port}`), port, watch: ['lib', 'nope'] } },
  });
  write(root, 'a/lib/app.js');
  const fleet = startFleet(config, [], { out, color: false, watch: true, watchIntervalMs: 50 });
  try {
    await fleet.ready;
    assert.match(output(), /a watch path not found: a[\\/]nope/);
    const before = row(fleet, 'a')?.pid;
    write(root, 'a/lib/app.js', 'changed');
    await restarted(fleet, 'a', before);
    assert.match(output(), /a lib[\\/]app\.js changed; restarting/);

    await fleet.stopServices(['a']);
    write(root, 'a/lib/app.js', 'changed again');
    await sleep(600);
    assert.equal(row(fleet, 'a')?.status, 'stopped');
  } finally {
    await fleet.stop();
  }
});

test('--watch: 함께 재시작하던 서비스 중 하나만 또 바뀌어도 나머지까지 다시 띄운다', async () => {
  const [pa, pb] = await Promise.all([freePort(), freePort()]);
  const health = { tcp: true, interval: 0.1 };
  const { config, out, root } = setup({
    services: {
      a: { cmd: fake(`--port=${pa} --delay=1000`), port: pa, health, watch: ['a', 'common'] },
      b: { cmd: fake(`--port=${pb} --delay=1000`), port: pb, health, watch: ['b', 'common'] },
    },
  });
  for (const dir of ['a', 'b', 'common']) write(root, `${dir}/x.js`);
  const fleet = startFleet(config, [], { out, color: false, watch: true, watchIntervalMs: 50 });
  try {
    await fleet.ready;
    write(root, 'common/x.js', 'changed');
    await until(() => ['a', 'b'].every((n) => row(fleet, n)?.status === 'starting'), '둘 다 시작 중');
    const before = row(fleet, 'b')?.pid;
    write(root, 'a/x.js', 'changed');
    await restarted(fleet, 'b', before);
    await until(() => row(fleet, 'a')?.status === 'ready', 'a 준비');
  } finally {
    await fleet.stop();
  }
});

test('--watch: 서비스를 차례로 확인하는 사이에 공용 파일이 바뀌어도 함께 재시작한다', async () => {
  const [pa, pb] = await Promise.all([freePort(), freePort()]);
  const health = { tcp: true, interval: 0.1 };
  const { config, out, output, root } = setup({
    services: {
      a: { cmd: fake(`--port=${pa}`), port: pa, health, watch: 'common' },
      b: { cmd: fake(`--port=${pb}`), port: pb, health, watch: 'common' },
    },
  });
  write(root, 'common/x.js');
  const watch = config.services.b!.watch!;
  const { paths } = watch;
  let armed = false;
  Object.defineProperty(watch, 'paths', {
    get() {
      if (armed) write(root, 'common/x.js', 'changed');
      armed = false;
      return paths;
    },
  });
  const fleet = startFleet(config, [], { out, color: false, watch: true, watchIntervalMs: 50 });
  try {
    await fleet.ready;
    const before = row(fleet, 'a')?.pid;
    const mark = output().length;
    armed = true;
    await restarted(fleet, 'a', before);
    const log = output().slice(mark);
    assert.ok(log.indexOf(`a ${path.join('common', 'x.js')} changed`) < log.indexOf('b stopping'), log);
  } finally {
    await fleet.stop();
  }
});

test('--watch: 헬스 체크 중에 깨진 코드를 저장하면, 남겨 둔 프로세스가 준비되는지 계속 확인한다', async () => {
  const port = await freePort();
  const { config, out, output, root } = setup({
    services: { a: { dir: 'a', build: BUILD, cmd: fake(`--port=${port} --delay=1200`), port, health: { tcp: true, interval: 0.1 } } },
  });
  write(root, 'a/src/Main.java');
  const fleet = startFleet(config, [], { out, color: false, watch: true, watchIntervalMs: 50 });
  try {
    await fleet.ready;
    write(root, 'a/src/Main.java', 'good');
    await until(() => row(fleet, 'a')?.status === 'starting', '시작 중');
    const kept = row(fleet, 'a')?.pid;
    write(root, 'broken');
    write(root, 'a/src/Main.java', 'broken code');
    await until(() => /the running process is kept/.test(output()), '빌드 실패');
    await until(() => row(fleet, 'a')?.status === 'ready', '남겨 둔 프로세스 준비');
    assert.equal(row(fleet, 'a')?.pid, kept);
  } finally {
    await fleet.stop();
  }
});

test('--watch: infra를 띄우지 못하면 파일 변경을 기다리지 않고 끝난다', async () => {
  const { config, out } = setup({
    infra: { services: ['db'] },
    services: { a: { cmd: fake('--port=0'), health: 'none', watch: true } },
  });
  const original = process.env.PATH;
  process.env.PATH = tempDir();
  const fleet = startFleet(config, [], { out, color: false, watch: true, watchIntervalMs: 50 });
  process.env.PATH = original;
  try {
    const rows = await fleet.ready;
    assert.equal(rows[0]?.status, 'skipped');
    assert.deepEqual(fleet.watching(), []);
    await fleet.allExited;
  } finally {
    await fleet.stop();
  }
});
