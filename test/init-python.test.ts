import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { detectProject, renderConfig, type DetectedApp } from '../src/init.ts';
import { loadConfig } from '../src/config.ts';
import { tempDir, write } from './helpers.ts';

type Files = Record<string, string>;

const VENV = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
const PY = path.normalize(VENV);
const FASTAPI = 'from fastapi import FastAPI\n\napp = FastAPI()\n';
const FLASK = 'from flask import Flask\n\napp = Flask(__name__)\n';
const main = (body: string) => `\nif __name__ == "__main__":\n    ${body}\n`;

function detect(files: Files) {
  const root = path.join(tempDir('devfleet-init-python-'), 'shop');
  fs.mkdirSync(root);
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  const project = detectProject(root, { useDocker: false });
  const apps: Record<string, DetectedApp> = Object.fromEntries(project.apps.map((a) => [a.name, a]));
  const file = path.join(root, 'devfleet.yaml');
  const text = renderConfig(project);
  fs.writeFileSync(file, text);
  const config = loadConfig(file);
  assert.deepEqual(config.errors, [], text);
  return { project, apps, names: Object.keys(apps).sort(), config };
}

function one(files: Files, dependencies = 'fastapi\nuvicorn\nflask\n') {
  const inApp = Object.fromEntries(Object.entries(files).map(([rel, text]) => [`api/${rel}`, text]));
  const app = detect({ 'api/requirements.txt': dependencies, [`api/${VENV}`]: '', ...inApp }).apps.api;
  return app ? [app.cmd.replace(`${PY} `, ''), app.port] : null;
}

test('init: FastAPI, Flask, Django 서버를 찾고 라이브러리와 스크립트는 제외한다', () => {
  const { names, config, project } = detect({
    'orders/requirements.txt': 'fastapi\nuvicorn\n',
    'orders/main.py': FASTAPI,
    [`orders/${VENV}`]: '',
    'web/requirements.txt': 'Flask==3.0.0\n',
    'web/app.py': FLASK,
    [`web/${VENV}`]: '',
    'admin/manage.py': 'import os\nos.environ.setdefault("DJANGO_SETTINGS_MODULE", "admin.settings")\n',
    [`admin/${VENV}`]: '',
    'lib/pyproject.toml': '[project]\nname = "fastapi-helpers"\ndependencies = ["fastapi"]\n',
    'lib/src/helpers/__init__.py': 'from fastapi import APIRouter\n',
    'crawler/requirements.txt': 'requests\n',
    'crawler/run.py': `import subprocess\n${main('subprocess.run(["ls"])')}`,
    'notes/main.py': FASTAPI,
  });
  assert.deepEqual(names, ['admin', 'orders', 'web'], '의존성 파일이 없는 폴더도 제외한다');
  assert.equal(config.services.orders?.cmd, `${PY} -m uvicorn main:app --port 8000`);
  assert.equal(config.services.orders?.port, 8000);
  assert.deepEqual(config.services.orders?.env, { PYTHONUNBUFFERED: '1' });
  assert.equal(config.services.web?.cmd, `${PY} -m flask --app app run --port 5000`);
  assert.equal(config.services.web?.port, 5000);
  assert.equal(config.services.admin?.cmd, `${PY} manage.py runserver 8000`);
  assert.deepEqual(project.warnings, [
    'Port 8000 is used by more than one service (admin, orders). Only one of them can run on it, so change the others in the app and here.',
  ]);
});

test('init: Python 앱 객체의 위치와 이름, 팩토리 함수에 맞는 명령을 만든다', () => {
  const cases: [Files, string][] = [
    [{ 'app/main.py': FASTAPI }, '-m uvicorn app.main:app --port 8000'],
    [{ 'main.py': 'import fastapi\nservice: fastapi.FastAPI = fastapi.FastAPI(\n    title="x",\n)\n' }, '-m uvicorn main:service --port 8000'],
    [{ 'src/main.py': FASTAPI }, '-m uvicorn --app-dir src main:app --port 8000'],
    [{ 'src/main.py': `from src.db import engine\n${FASTAPI}` }, '-m uvicorn src.main:app --port 8000'],
    [{ 'src/shop/__init__.py': '', 'src/shop/main.py': FASTAPI }, '-m uvicorn --app-dir src shop.main:app --port 8000'],
    [
      { 'main.py': 'from fastapi import FastAPI\n\ndef create_app():\n    app = FastAPI()\n    return app\n' },
      '-m uvicorn --factory main:create_app --port 8000',
    ],
    [{ 'app/__init__.py': 'from flask import Flask\n\ndef create_app(config=None):\n    return Flask(__name__)\n' }, '-m flask --app app run --port 5000'],
    [{ 'wsgi.py': 'from shop import create_app\n\nserver = create_app()\n', 'requirements.txt': 'flask\n' }, '-m flask --app wsgi:server run --port 5000'],
  ];
  for (const [files, cmd] of cases) assert.equal(one(files)?.[0], cmd, JSON.stringify(files));
  assert.equal(one({ 'main.py': 'from fastapi import FastAPI\n\ndef create_app(settings):\n    return FastAPI()\n' }), null, '인자가 필요한 팩토리는 실행할 수 없다');
  assert.equal(one({ 'main.py': '"""\napp = FastAPI()\n"""\n# app = FastAPI()\nfrom fastapi import APIRouter\n' }), null, '주석과 문서 문자열은 읽지 않는다');
});

test('init: 스스로 서버를 띄우는 Python 파일은 그대로 실행하고 코드의 포트를 읽는다', () => {
  const cases: [Files, string, number | null][] = [
    [{ 'app.py': FLASK + main("app.run(host='0.0.0.0', port=5001)") }, 'app.py', 5001],
    [{ 'app.py': FLASK + main('app.run(debug=True)') }, 'app.py', 5000],
    [{ 'app.py': FLASK + main('app.run("0.0.0.0", 5002)') }, 'app.py', 5002],
    [{ 'main.py': FASTAPI + main('uvicorn.run(\n        "main:app",\n        host="0.0.0.0",\n        port=8001,\n    )') }, 'main.py', 8001],
    [{ 'main.py': FASTAPI + main('uvicorn.run(app)') }, 'main.py', 8000],
    [{ 'main.py': `PORT = int(os.getenv("PORT", "8002"))\n${FASTAPI}${main('uvicorn.run(app, port=PORT)')}` }, 'main.py', 8002],
    [{ 'main.py': FASTAPI + main('uvicorn.run(app, port=int(os.environ.get("PORT") or 8003))') }, 'main.py', 8003],
    [{ 'main.py': FASTAPI + main('uvicorn.run(app, port=int(os.environ["API_PORT"]))'), '.env': 'API_PORT=8004\n' }, 'main.py', 8004],
    [{ 'main.py': FASTAPI + main('uvicorn.run(app, port=settings.port)') }, 'main.py', null],
    [{ 'main.py': FASTAPI + main('uvicorn.run(app, **options)') }, 'main.py', null],
    [{ 'app/main.py': FASTAPI + main('uvicorn.run(app, port=8005)') }, '-m app.main', 8005],
    [{ 'src/main.py': FASTAPI + main('uvicorn.run(app, port=8006)') }, 'src/main.py', 8006],
    [{ 'run.py': `from shop import create_app\n\napp = create_app()\n${main('app.run(port=5003)')}`, 'requirements.txt': 'flask\n' }, 'run.py', 5003],
  ];
  for (const [files, cmd, port] of cases) assert.deepEqual(one(files), [cmd, port], JSON.stringify(files));
});

test('init: Dockerfile의 서버 명령에서 Python 앱과 포트를 찾는다', () => {
  const cases: [string, string, number][] = [
    ['CMD ["uvicorn", "service:api", "--host", "0.0.0.0", "--port", "9000"]', '-m uvicorn service:api --port 9000', 9000],
    ['EXPOSE 9001\nCMD uvicorn service:api --host 0.0.0.0', '-m uvicorn service:api --port 9001', 9001],
    ['CMD ["gunicorn", "-k", "uvicorn.workers.UvicornWorker", \\\n  "-b", "0.0.0.0:9002", "service:api"]', '-m uvicorn service:api --port 9002', 9002],
    ['CMD ["sh", "-c", "uvicorn service:api --port ${PORT:-9003}"]', '-m uvicorn service:api --port 9003', 9003],
    ['CMD ["fastapi", "run", "service.py", "--port", "80"]', '-m uvicorn service:other --port 8000', 8000],
  ];
  const service = 'from fastapi import FastAPI\nother = FastAPI()\napi = FastAPI()\n';
  for (const [docker, cmd, port] of cases) {
    assert.deepEqual(one({ Dockerfile: `FROM python:3.13\n${docker}\n`, 'service.py': service }), [cmd, port], docker);
  }
});

test('init: 가상 환경이나 uv, Poetry에 맞춰 실행하고, 없으면 경고한다', () => {
  const cmd = (files: Files) => {
    const { apps, project } = detect({ 'api/main.py': FASTAPI, ...files });
    return [apps.api?.cmd, project.warnings.length];
  };
  const project = '[project]\nname = "api"\ndependencies = ["fastapi[standard]"]\n';
  assert.deepEqual(cmd({ 'api/pyproject.toml': project, 'api/uv.lock': '', [`api/${VENV}`]: '' }), ['uv run uvicorn main:app --port 8000', 0]);
  assert.deepEqual(cmd({ 'api/pyproject.toml': project, 'uv.lock': '' }), ['uv run uvicorn main:app --port 8000', 0], '워크스페이스 루트의 uv.lock');
  assert.deepEqual(cmd({ 'api/pyproject.toml': '[tool.poetry]\nname = "api"\n' }), ['poetry run uvicorn main:app --port 8000', 0]);
  assert.deepEqual(cmd({ 'api/Pipfile': '[packages]\nfastapi = "*"\n' }), ['pipenv run uvicorn main:app --port 8000', 0]);
  assert.deepEqual(cmd({ 'api/requirements.txt': 'fastapi\n', 'uv.lock': '', [VENV]: '' }), [`${path.join('..', PY)} -m uvicorn main:app --port 8000`, 0], 'requirements.txt만 있으면 상위의 가상 환경만 쓴다');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  assert.deepEqual(cmd({ 'api/requirements.txt': 'fastapi\n' }), [`${python} -m uvicorn main:app --port 8000`, 1]);
});

test('init: Python 서비스에도 Compose의 포트와 depends_on을 적용하고, 루트 .env의 PORT가 덮지 못하게 한다', () => {
  const { config } = detect({
    '.env': 'PORT=8080\n',
    'compose.yaml': JSON.stringify({
      services: {
        api: { build: './api', ports: ['9000:9100'], depends_on: ['db', 'web'] },
        web: { build: './web', ports: ['80:80'] },
        db: { image: 'postgres:17' },
      },
    }),
    'api/requirements.txt': 'fastapi\n',
    'api/main.py': FASTAPI,
    'web/requirements.txt': 'flask\n',
    'web/app.py': FLASK + main('app.run(port=os.environ.get("PORT", 5000))'),
  });
  assert.equal(config.services.api?.port, 9100);
  assert.match(config.services.api?.cmd ?? '', /--port 9100$/);
  assert.deepEqual(config.services.api?.dependsOn, ['web']);
  assert.deepEqual(config.infra?.services, ['db']);
  assert.equal(config.services.web?.port, 5000);
  assert.deepEqual(config.services.web?.env, { PYTHONUNBUFFERED: '1', PORT: '5000' });
});
