import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { detectProject, renderConfig, type DetectedApp, type DetectedProject } from '../src/init.ts';
import { loadConfig } from '../src/config.ts';
import type { Config } from '../src/types.ts';
import { tempDir, write } from './helpers.ts';

type Files = Record<string, string | Record<string, unknown>>;

const BOOT = "plugins { id 'org.springframework.boot' version '3.5.0' }\n";
const pkg = (scripts: Record<string, string>, extra: Record<string, unknown> = {}) => ({ scripts, ...extra });

function makeRoot(files: Files): string {
  const root = path.join(tempDir('devfleet-init-node-'), 'shop');
  fs.mkdirSync(root);
  for (const [rel, content] of Object.entries(files)) write(root, rel, typeof content === 'string' ? content : JSON.stringify(content));
  return root;
}

function detect(files: Files, options: { jar?: boolean } = {}) {
  const root = makeRoot(files);
  const project: DetectedProject = detectProject(root, { useDocker: false, ...options });
  const apps: Record<string, DetectedApp> = Object.fromEntries(project.apps.map((a) => [a.name, a]));
  const text = renderConfig(project);
  const file = path.join(root, 'devfleet.yaml');
  fs.writeFileSync(file, text);
  const config: Config = loadConfig(file);
  assert.deepEqual(config.errors, [], text);
  return { root, project, apps, names: Object.keys(apps).sort(), text, config };
}

const detectOne = (scripts: Record<string, string>, files: Files = {}): DetectedApp | undefined =>
  detect({ 'app/package.json': pkg(scripts), ...files }).apps.app;

test('init: package.json의 dev, start:dev, start 순서로 서버 스크립트를 고르고 자기 폴더에서 실행한다', () => {
  const { root, names, config, text } = detect({
    'web/package.json': pkg({ start: 'next start', dev: 'next dev' }),
    'api/package.json': pkg({ start: 'nest start', 'start:dev': 'nest start --watch', build: 'nest build' }),
    'worker/package.json': pkg({ dev: 'tsc -w', start: 'node dist/index.js' }),
    'lib/package.json': pkg({ dev: 'tsup src/index.ts --watch', build: 'tsup', test: 'vitest' }),
    'empty/package.json': {},
    'broken/package.json': '{ "scripts": ',
  });
  assert.deepEqual(names, ['api', 'web', 'worker'], '서버를 띄우지 않는 라이브러리와 깨진 package.json은 제외');
  assert.equal(config.services.web?.cmd, 'npm run dev');
  assert.equal(config.services.web?.dir, path.join(root, 'web'));
  assert.equal(config.services.web?.port, 3000);
  assert.deepEqual(config.services.web?.health, { type: 'tcp', port: 3000, timeout: 180, interval: 1 });
  assert.equal(config.services.api?.cmd, 'npm run start:dev');
  assert.equal(config.services.worker?.cmd, 'npm run start', '빌드만 하는 dev는 건너뛴다');
  assert.match(text, / {4}cmd: npm run start:dev\n {4}# port: not found\. Set the port/);
});

test('init: 포트 근거가 없으면 지어내지 않고 안내 주석만 남긴다', () => {
  const { apps, config, text } = detect({ 'api/package.json': pkg({ dev: 'node --watch server.js' }) });
  assert.equal(apps.api?.port, null);
  assert.equal(config.services.api?.port, null);
  assert.equal(config.services.api?.health.type, 'none');
  assert.doesNotMatch(text, /^ {4}port:/m);
  assert.match(text, /# port: not found/);
});

test('init: 자식 패키지만 실행하는 워크스페이스 루트는 제외한다', () => {
  const child = { 'apps/web/package.json': pkg({ dev: 'vite' }) };
  const roots: [Record<string, unknown>, Files?][] = [
    [pkg({ dev: 'turbo run dev', start: 'node apps/web/dist/server.js' }, { workspaces: ['apps/*'] })],
    [pkg({ dev: 'nx run-many -t dev' }), { 'pnpm-workspace.yaml': 'packages: ["apps/*"]\n' }],
    [pkg({ start: 'lerna run start --parallel' }), { 'lerna.json': '{}' }],
    [pkg({ dev: 'pnpm -r --parallel dev' })],
    [pkg({ dev: 'pnpm --filter web dev' })],
    [pkg({ dev: 'npm run dev --workspaces --if-present' })],
    [pkg({ dev: 'npm run dev -w web' })],
    [pkg({ dev: 'yarn workspaces foreach -A run dev' })],
    [pkg({ dev: 'concurrently -n web "npm:dev:*"', 'dev:web': 'npm run dev --prefix apps/web' })],
    [pkg({ dev: 'run-p dev:*', 'dev:types': 'tsc -w', 'dev:web': 'cd apps/web && npm run dev' })],
  ];
  for (const [root, files] of roots) {
    assert.deepEqual(detect({ 'package.json': root, ...child, ...files }).names, ['web'], JSON.stringify(root.scripts));
  }
});

test('init: 워크스페이스 루트가 아니면 concurrently나 다른 패키지 빌드가 섞여 있어도 서비스로 본다', () => {
  assert.equal(detectOne({ dev: 'concurrently -n "ts,app" -c "blue,green" "tsc -w" "PORT=5001 nodemon dist/app.js"' })?.port, 5001);
  assert.equal(detectOne({ dev: 'npm-run-all --parallel dev:*', 'dev:ts': 'tsc -w 2>&1', 'dev:app': 'node app.js --port=5002' })?.port, 5002);
  assert.equal(detectOne({ dev: 'pnpm --filter @shop/db build && next dev' })?.port, 3000);
  assert.equal(detectOne({ dev: 'tsup --watch --onSuccess "node dist/index.js"' })?.cmd, 'npm run dev');
  assert.equal(detectOne({ dev: 'cd src && node index.js' })?.cmd, 'npm run dev');
  assert.equal(detectOne({ dev: 'npm run dev' }), undefined, '자기 자신을 부르는 스크립트');
  assert.equal(detectOne({ start: './gradlew bootRun', dev: 'docker compose up' }), undefined);
});

test('init: 루트 서버가 자식 패키지까지 띄우면 혼자 뜨는 스크립트를 고르고, 없으면 경고한다', () => {
  const client = { 'client/package.json': pkg({ start: 'react-scripts start' }) };
  const dev = 'concurrently "npm run server" "npm start --prefix client"';
  const own = detect({ 'package.json': pkg({ dev, server: 'nodemon server.js', start: 'node server.js' }), ...client });
  assert.deepEqual(own.names, ['client', 'shop']);
  assert.equal(own.apps.shop?.cmd, 'npm run start');
  assert.deepEqual(own.project.warnings, []);

  const mixed = detect({ 'package.json': pkg({ dev, server: 'nodemon server.js' }), ...client });
  assert.equal(mixed.apps.shop?.cmd, 'npm run dev');
  assert.match(mixed.text, /# Please check:\n# {3}- shop: its "dev" script also starts other packages/);
});

test('init: 패키지 매니저는 packageManager나 잠금 파일에서 찾고, 프로젝트 루트까지 올라간다', () => {
  const app = { 'apps/web/package.json': pkg({ dev: 'next dev' }) };
  const cmd = (files: Files) => detect({ ...app, ...files }).apps.web?.cmd;
  assert.equal(cmd({}), 'npm run dev');
  assert.equal(cmd({ 'package.json': { packageManager: 'pnpm@9.12.0' }, 'package-lock.json': '{}' }), 'pnpm dev', 'packageManager가 잠금 파일보다 우선');
  assert.equal(cmd({ 'pnpm-lock.yaml': '' }), 'pnpm dev');
  assert.equal(cmd({ 'yarn.lock': '' }), 'yarn dev');
  assert.equal(cmd({ 'bun.lock': '' }), 'bun run dev');
  assert.equal(cmd({ 'pnpm-lock.yaml': '', 'apps/web/package-lock.json': '{}' }), 'npm run dev', '가까운 폴더가 우선');

  const root = makeRoot({ 'yarn.lock': '', 'inner/web/package.json': pkg({ dev: 'next dev' }) });
  const inner = detectProject(path.join(root, 'inner'), { useDocker: false });
  assert.equal(inner.apps[0]?.cmd, 'npm run dev', '프로젝트 루트 밖의 잠금 파일은 보지 않는다');
});

test('init: 스크립트의 포트 옵션과 PORT=를 읽는다', () => {
  const cases: [Record<string, string>, number | null][] = [
    [{ dev: 'next dev --turbo -p 3001' }, 3001],
    [{ dev: 'vite --port=4000' }, 4000],
    [{ dev: 'PORT=3002 next dev' }, 3002],
    [{ dev: 'cross-env NODE_ENV=development PORT=3003 npm run serve', serve: 'nodemon src/index.js' }, 3003],
    [{ dev: 'npm start -- --port 3004', start: 'node index.js' }, 3004],
    [{ start: 'set PORT=3005&& react-scripts start' }, 3005],
    [{ dev: 'next dev -p ${PORT:-3006}' }, 3006],
    [{ dev: 'next dev -p $PORT' }, null],
    [{ dev: 'PORT=3007 vite' }, 5173],
    [{ start: 'node -p process.version && node index.js' }, null],
  ];
  for (const [scripts, port] of cases) assert.equal(detectOne(scripts)?.port, port, JSON.stringify(scripts));
});

test('init: 프레임워크 기본 포트는 설정 파일에 다른 포트가 없을 때만 쓴다', () => {
  const vite = (config: string, env = '') => detectOne({ dev: 'vite' }, { 'app/vite.config.ts': config, 'app/.env': env })?.port;
  assert.equal(vite('export default defineConfig({ plugins: [react()] })'), 5173);
  assert.equal(vite('export default { server: { hmr: { port: 1 }, // port: 2\n port: 3333 } }'), 3333);
  assert.equal(vite('export default { server: { port: Number(env.PORT) } }'), null, '계산된 값은 추측하지 않는다');
  assert.equal(vite('export default { server: { port: Number(env.PORT) } }', 'PORT=3100\n'), 3100);
  assert.equal(vite('export default {}', 'PORT=3100\n'), 5173, 'Vite는 PORT를 읽지 않는다');
  assert.equal(detectOne({ start: 'ng serve' })?.port, 4200);
  assert.equal(detectOne({ start: 'ng serve' }, { 'app/angular.json': '{ "serve": { "options": { "port": 4300 } } }' })?.port, 4300);
});

test('init: 프레임워크가 없으면 진입 파일의 listen()에 적힌 포트를 쓴다', () => {
  const nest = (main: string, files: Files = {}) =>
    detectOne({ 'start:dev': 'nest start --watch' }, { 'app/src/main.ts': main, ...files })?.port;
  assert.equal(nest('async function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  await app.listen(process.env.PORT ?? 3000);\n}\n'), 3000);
  assert.equal(nest('await app.listen(4100);'), 4100);
  assert.equal(nest('await app.listen(8080);', { 'app/nest-cli.json': '{ "sourceRoot": "apps/api/src" }' }), null, 'nest-cli.json의 sourceRoot를 따른다');
  assert.equal(nest('', { 'app/nest-cli.json': '{ "sourceRoot": "server", "entryFile": "boot" }', 'app/server/boot.ts': 'app.listen(4200)' }), 4200);

  const express = (start: string, files: Files) => detectOne({ start }, files)?.port;
  const server = "const PORT = process.env.PORT || 5000;\napp.listen(PORT, () => console.log(`http://localhost:${PORT}`));\n";
  assert.equal(express('node server.js', { 'app/server.js': server }), 5000);
  assert.equal(express('node dist/index.js', { 'app/src/index.ts': server }), 5000, '빌드 결과 대신 src의 원본을 읽는다');
  assert.equal(express('nodemon', { 'app/package.json': pkg({ start: 'nodemon' }, { main: 'app.js' }), 'app/app.js': server }), 5000);
  assert.equal(express('tsx watch src/index.ts', { 'app/src/index.ts': 'const port = parseInt(process.env.PORT ?? "5100", 10);\nserver.listen(port);' }), 5100);
  assert.equal(express('node index.js', { 'app/index.js': 'await fastify.listen({ port: Number(process.env.PORT) || 5200, host: "0.0.0.0" });' }), 5200);
  assert.equal(express('node index.js', { 'app/index.js': 'const port = 5300;\nawait fastify.listen({ port });' }), 5300);
  assert.equal(express('node index.js', { 'app/index.js': 'const port = process.env.PORT || 5350\napp.listen(port, () => {})\n' }), 5350, '세미콜론이 없는 코드');
  assert.equal(express('node index.js', { 'app/index.js': 'app.listen(process.env.API_PORT ?? 5400)', 'app/.env': 'API_PORT=5500\n' }), 5500);

  const none = (code: string) => express('node index.js', { 'app/index.js': code });
  assert.equal(none('app.listen(config.port)'), null, '설정 객체에서 오는 값은 추측하지 않는다');
  assert.equal(none('app.listen(process.env.PORT)'), null);
  assert.equal(none('app.listen(port)'), null, '어디서 오는지 모르는 변수');
  assert.equal(none('http.listen(3000);\nadmin.listen(3001);'), null, '포트가 여럿이면 고르지 않는다');
  assert.equal(none('// app.listen(3000)\nmodule.exports = app;'), null, '주석은 읽지 않는다');
  assert.equal(none('import "./server.js";'), null, '다른 파일까지 따라가지 않는다');
});

test('init: listen()이 PORT를 읽으면 루트 .env의 PORT가 덮지 못하게 env에 적는다', () => {
  const { config } = detect({
    '.env': 'PORT=8080\n',
    'api/package.json': pkg({ start: 'node server.js' }),
    'api/server.js': 'app.listen(process.env.PORT || 3000);',
    'fixed/package.json': pkg({ start: 'node server.js' }),
    'fixed/server.js': 'app.listen(3001);',
  });
  assert.equal(config.services.api?.port, 3000);
  assert.deepEqual(config.services.api?.env, { PORT: '3000' });
  assert.equal(config.services.fixed?.port, 3001);
  assert.deepEqual(config.services.fixed?.env, {});
});

test('init: 서비스의 .env PORT를 쓰고, 루트 .env의 PORT가 덮지 못하게 env에 적는다', () => {
  const { config, project } = detect({
    '.env': 'PORT=8080\n',
    'api/package.json': pkg({ dev: 'node --watch server.js' }),
    'api/.env': 'PORT=4000\n',
    'web/package.json': pkg({ dev: 'next dev' }),
    'worker/package.json': pkg({ dev: 'node worker.js' }),
  });
  assert.equal(config.services.api?.port, 4000);
  assert.deepEqual(config.services.api?.env, { PORT: '4000' });
  assert.equal(config.services.web?.port, 3000);
  assert.deepEqual(config.services.web?.env, { PORT: '3000' });
  assert.equal(config.services.worker?.port, null, '루트 .env의 PORT는 이 서비스의 근거가 아니다');
  assert.deepEqual(project.warnings, []);
});

test('init: Compose의 build 경로, depends_on, 포트를 Node 서비스에도 적용한다', () => {
  const { project, config, text } = detect({
    'services/order/package.json': pkg({ dev: 'node --watch index.js' }),
    'services/user/package.json': pkg({ dev: 'node --watch index.js' }),
    'services/mail/package.json': pkg({ dev: 'node --watch index.js' }),
    'frontend/package.json': pkg({ dev: 'vite' }),
    'compose.yaml': `services:
  db: { image: postgres:17 }
  redis: { image: redis:8 }
  grafana: { image: grafana/grafana }
  user-api: { build: ./services/user, ports: ["127.0.0.1:8081:4001", "9229:9229"], depends_on: [db] }
  order-api:
    build: { context: ., dockerfile: services/order/Dockerfile }
    environment: [PORT=4002]
    depends_on: { user-api: { condition: service_started }, redis: {} }
  mail-api: { build: ./services/mail, ports: ["5001:5001", "5002:5002"] }
  web: { build: ./frontend, ports: ["80:80"], depends_on: [order-api] }
`,
  });
  assert.deepEqual(Object.keys(config.services), ['mail-api', 'user-api', 'order-api', 'web']);
  assert.equal(config.services['user-api']?.port, 4001, '로컬 프로세스가 여는 쪽은 컨테이너 포트');
  assert.equal(config.services['order-api']?.port, 4002);
  assert.deepEqual(config.services['order-api']?.env, { PORT: '4002' });
  assert.equal(config.services['mail-api']?.port, null, '포트가 여러 개면 고르지 않는다');
  assert.equal(config.services.web?.port, 5173, '이미지 안의 nginx 포트가 아니라 개발 서버 포트');
  assert.deepEqual(config.services['order-api']?.dependsOn, ['user-api']);
  assert.deepEqual(config.services.web?.dependsOn, ['order-api']);
  assert.deepEqual(project.infra, ['db', 'redis']);
  assert.match(text, /services: \[db, redis\]/);
});

test('init: 같은 포트를 쓰는 서비스가 있으면 경고한다', () => {
  const { project, text } = detect({
    'admin/package.json': pkg({ dev: 'vite' }),
    'web/package.json': pkg({ dev: 'vite' }),
    'api/package.json': pkg({ dev: 'next dev' }),
  });
  assert.equal(project.warnings.length, 1);
  assert.match(project.warnings[0] ?? '', /^Port 5173 is used by more than one service \((admin, web|web, admin)\)/);
  assert.match(text, /# Please check:\n# {3}- Port 5173/);
});

test('init: Spring 프로젝트 안의 프론트엔드도 함께 찾고, --jar에서도 Node는 cmd로 실행한다', () => {
  const files: Files = {
    'gradlew': '',
    'build.gradle': BOOT + "implementation 'eureka-client'\n",
    'src/main/resources/application.yml': 'server:\n  port: 8080\n',
    'package.json': pkg({ start: 'ng serve' }),
    'frontend/package.json': pkg({ dev: 'vite' }),
  };
  const plain = detect(files);
  assert.deepEqual(plain.names, ['frontend', 'shop', 'shop-node']);
  assert.equal(plain.config.services.shop?.cmd, './gradlew bootRun');
  assert.match(plain.project.warnings.join('\n'), /Apps use Eureka \(shop\),/, 'Spring 규칙은 Spring 앱만 본다');

  const { config, text } = detect(files, { jar: true });
  assert.equal(config.services.shop?.jar, 'build/libs/*.jar');
  assert.equal(config.services.frontend?.jar, null);
  assert.equal(config.services.frontend?.build, null);
  assert.equal(config.services.frontend?.cmd, 'npm run dev');
  assert.match(text, /# Jar mode:/);
  assert.doesNotMatch(detect({ 'web/package.json': pkg({ dev: 'vite' }) }, { jar: true }).text, /java_opts/);
});

test('init: Spring만 있는 프로젝트의 출력은 그대로다', () => {
  const { text } = detect({
    'api/build.gradle': BOOT,
    'api/gradlew': '',
    'api/src/main/resources/application.yml': 'server:\n  port: 8081\n',
    'batch/build.gradle': BOOT,
    'batch/gradlew': '',
    'batch/src/main/resources/application.yml': 'server:\n  port: 8081\n',
  });
  assert.equal(
    text,
    `# devfleet config — a draft generated by \`devfleet init\`. Edit it to fit your setup.
# Run: devfleet up [service or group ...]

services:
  api:
    dir: api
    cmd: ./gradlew bootRun
    port: 8081
    # health: when omitted, the service is ready once the port accepts connections

  batch:
    dir: batch
    cmd: ./gradlew bootRun
    port: 8081
    # health: when omitted, the service is ready once the port accepts connections

# Group services you often start together, then run \`devfleet up core\`.
# groups:
#   core: [api, batch]
`,
  );
});
