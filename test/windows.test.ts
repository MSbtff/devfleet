import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { findListeners, parseNetstat } from '../src/ports.ts';
import { windowsCommand } from '../src/process.ts';
import { tail } from '../src/tail.ts';
import { startFleet } from '../src/runner.ts';
import { FAKE, freePort, IS_WIN, setup, sleep, tempDir, write } from './helpers.ts';

test('findListeners: 포트를 듣고 있는 프로세스의 PID와 이름을 찾는다', async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as net.AddressInfo;
    const listeners = await findListeners(port);
    assert.deepEqual(listeners.map((l) => l.pid), [process.pid]);
    assert.match(listeners[0]!.command, IS_WIN ? /^node\.exe$/i : /./);
  } finally {
    server.close();
  }
});

test('parseNetstat: 상태 이름의 언어와 상관없이 듣고 있는 PID만 한 번씩 고른다', () => {
  const output = [
    '',
    'Active Connections',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       4321',
    '  TCP    [::]:8080              [::]:0                 ABHÖREN         4321',
    '  TCP    127.0.0.1:8080         127.0.0.1:50123        ESTABLISHED     4321',
    '  TCP    127.0.0.1:50123        127.0.0.1:8080         ESTABLISHED     77',
    '  TCP    0.0.0.0:18080          0.0.0.0:0              LISTENING       88',
    '  TCP    127.0.0.1:8080         127.0.0.1:50124        TIME_WAIT       0',
    '  UDP    0.0.0.0:8080           *:*                                    99',
  ].join('\r\n');
  assert.deepEqual(parseNetstat(output, 8080), [4321]);
  assert.deepEqual(parseNetstat(output, 9090), []);
});

test('windowsCommand: 실행할 파일의 경로만 역슬래시로 바꾸고 인자와 URL은 그대로 둔다', () => {
  const root = tempDir();
  write(root, 'venv/Scripts/python.exe', '');
  const convert = (cmd: string) => windowsCommand(cmd, root);
  assert.equal(convert('./gradlew :apps:menus:bootRun'), '.\\gradlew :apps:menus:bootRun');
  assert.equal(convert('../mvnw -pl apps/menus spring-boot:run'), '..\\mvnw -pl apps/menus spring-boot:run');
  assert.equal(convert('cd web && ./run.cmd http://localhost/x'), 'cd web && .\\run.cmd http://localhost/x');
  assert.equal(convert('venv/Scripts/python.exe -m api/main'), 'venv\\Scripts\\python.exe -m api/main');
  assert.equal(convert('cd/d C:\\work'), 'cd/d C:\\work');
  assert.equal(convert('"C:/Program Files/java" -jar a/b.jar'), '"C:/Program Files/java" -jar a/b.jar');
  assert.equal(convert('npm run dev'), 'npm run dev');
});

test('./gradlew처럼 쓴 명령은 Windows에서 gradlew.bat을 실행한다', async () => {
  const port = await freePort();
  const { config, out, output, root } = setup({ services: { api: { dir: 'api', cmd: `./gradlew --port=${port}`, port } } });
  write(root, 'api/gradlew', `#!/bin/sh\necho from sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  write(root, 'api/gradlew.bat', `@echo off\r\necho from bat\r\n"${process.execPath}" "${FAKE}" %*\r\n`);
  fs.chmodSync(path.join(root, 'api', 'gradlew'), 0o755);
  const fleet = startFleet(config, [], { out, color: false });
  try {
    assert.equal((await fleet.ready)[0]?.status, 'ready', output());
    assert.match(output(), IS_WIN ? /from bat/ : /from sh/);
  } finally {
    await fleet.stop();
  }
});

test('tail: 마지막 n줄만 보여주고, 끝에 줄바꿈이 없거나 한글이 섞인 긴 파일도 읽는다', async () => {
  const file = path.join(tempDir(), 'a.log');
  const read = async (text: string, lines: number) => {
    fs.writeFileSync(file, text);
    const chunks: Buffer[] = [];
    const out = new PassThrough().on('data', (c: Buffer) => chunks.push(c));
    await tail(file, out, { lines });
    await sleep(0);
    return Buffer.concat(chunks).toString();
  };
  assert.equal(await read('1\n2\n3\n', 2), '2\n3\n');
  assert.equal(await read('1\n2\n3', 2), '2\n3');
  assert.equal(await read('1\n\n3\n', 2), '\n3\n');
  assert.equal(await read('1\n2\n', 10), '1\n2\n');
  assert.equal(await read('1\n2\n', 0), '');
  assert.equal(await read('', 5), '');
  const long = Array.from({ length: 20_000 }, (_, i) => `${i} 로그 한 줄`);
  assert.equal(await read(`${long.join('\n')}\n`, 9000), `${long.slice(-9000).join('\n')}\n`);
});

test('tail -f: 새로 쓴 줄을 이어서 보여주고, 파일이 비워지면 처음부터 다시 읽는다', async () => {
  const file = path.join(tempDir(), 'a.log');
  fs.writeFileSync(file, 'old\nlast\n');
  let text = '';
  const out = new PassThrough().on('data', (c) => (text += c));
  const until = async (expected: string) => {
    for (let i = 0; i < 200 && text !== expected; i += 1) await sleep(20);
    assert.equal(text, expected);
  };
  const stop = new AbortController();
  const done = tail(file, out, { lines: 1, follow: true, signal: stop.signal, intervalMs: 20 });
  await until('last\n');
  fs.appendFileSync(file, 'more\n');
  await until('last\nmore\n');
  fs.writeFileSync(file, 'new\n');
  await until('last\nmore\nnew\n');
  stop.abort();
  await done;
});
