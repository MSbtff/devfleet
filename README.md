# devfleet

[![CI](https://github.com/MSbtff/devfleet/actions/workflows/ci.yml/badge.svg)](https://github.com/MSbtff/devfleet/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@devmsbtff/devfleet.svg)](https://www.npmjs.com/package/@devmsbtff/devfleet)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A CLI that starts many microservices locally **in dependency order**, **waits until each one is healthy**, and **collects all logs in one place**.

Running a Spring Boot microservice project locally usually looks like this:

- Open nine terminals, run `set -a; source .env`, then `./gradlew bootRun` in each one
- Services start before Eureka is up and fill the logs with registration errors
- You hit Ctrl+C, but a JVM survives, and the next run fails with `Port 7071 was already in use`
- You jump between terminals trying to find which service printed what

devfleet turns all of that into one command.

```bash
devfleet init        # analyze the project and generate devfleet.yaml
devfleet up          # infra (Docker) → Eureka → business services → Gateway
```

Output from a real 9-service project (all services ready in about 41 seconds):

```
devfleet              │ ✔ infra ready in 0.1s
devfleet              │ ✔ eureka-server ready in 6.1s · http://127.0.0.1:8761
devfleet              │ account-service starting: ./gradlew bootRun  (AccountService)
devfleet              │ menus-service starting: ./gradlew bootRun  (MenusService)
...
devfleet              │ ✔ gateway-server ready in 5.1s · http://127.0.0.1:7070
devfleet              │
devfleet              │ SERVICE            STATUS   PORT  READY  PID
devfleet              │ eureka-server      ✔ ready  8761  6.1s   14719
devfleet              │ account-service    ✔ ready  7071  17.3s  14807
devfleet              │ menus-service      ✔ ready  7072  13.1s  14810
devfleet              │ disposals-service  ✔ ready  7077  6.1s   15066
devfleet              │ gateway-server     ✔ ready  7070  5.1s   15296
```

## Features

- **Project analysis with `init`**: finds Spring Boot apps (Gradle or Maven, single or multi-module), Node services (`package.json`), and Python services (FastAPI, Flask, Django), and fills in the port, run command, and, for Spring, the Actuator health URL.
  With `init --jar`, each Spring Boot app is built once and run with `java -jar` instead of `bootRun`, so no Gradle daemon stays busy per service.
  Placeholders such as `${PORT:7071}` in `application.yml` are resolved against `.env`.
  For Node it picks the `dev`, `start:dev`, or `start` script and the package manager (npm, pnpm, yarn, bun), and skips libraries and workspace roots that only start their children ([details](#node-services)).
  For Python it finds the app object or `manage.py` and runs it with the project's virtual environment, uv, or Poetry ([details](#python-services)).
  If there is a `compose.yaml`, service order and required infrastructure (DB, Redis, Kafka, …) are taken from `depends_on`.
- **Spring Cloud awareness**: apps that use Config Server, Eureka, Consul, or Nacos are started after that server.
  If the server is an app in the same project, devfleet depends on it; if it is an external product, devfleet finds it in `compose.yaml` and adds it to infra, or warns when it cannot.
  Mutual setups — Config Server registers with Eureka while Eureka reads its config from Config Server — are ordered Config → Eureka without creating a cycle.
- **Dependency order + health waiting**: a service starts only *after* its dependencies are ready. Services at the same level start in parallel.
- **Infra readiness that understands init containers**: Compose services count as ready when they are running and healthy, or when a one-shot init container exits with code 0.
- **Failure propagation**: when a service dies during startup, devfleet shows its last log lines and skips every service that depends on it.
- **Automatic restarts**: with `restart: on-failure`, a service that crashes while you work (a dropped DB connection, an out-of-memory error) comes back on its own instead of staying down until you notice. devfleet waits a little longer after each crash in a row and gives up when restarting does not help.
- **Watch mode**: `devfleet up --watch` rebuilds and restarts a service when its source files change, and keeps the old process running when the build fails.
- **Hybrid mode**: `devfleet up --local account-service` runs only the services you are editing from source and the rest as Docker Compose containers, in one dependency order and one log ([details](#hybrid-mode)).
- **Port conflict reporting**: tells you which PID holds a port. A healthy service that is already running (for example, one you are debugging in your IDE) is reused as-is.
- **Clean shutdown**: one Ctrl+C stops everything in reverse order (Gateway → business services → Eureka). Processes outside the process group, such as JVMs forked by the Gradle daemon, are found by port and stopped too.
- **Unified logs**: every line is prefixed with a colored service name, and each service also gets `.devfleet/logs/<service>.log`.

## Installation

Requires Node.js 20 or later.

```bash
npx @devmsbtff/devfleet init        # try it without installing
npm install -g @devmsbtff/devfleet   # or install the devfleet command globally
```

From source:

```bash
git clone https://github.com/MSbtff/devfleet.git && cd devfleet
npm install         # also builds the TypeScript sources into dist/
npm link            # makes the devfleet command available everywhere
```

## Usage

| Command | Description |
|---|---|
| `devfleet init` | Find the Spring Boot apps, [Node services](#node-services), and [Python services](#python-services) in the current folder and create `devfleet.yaml` (`--print`: print instead of writing, `--force`: overwrite, `--jar`: [jar mode](#jar-mode) for the Spring Boot apps) |
| `devfleet up [name...]` | Start services or groups together with their dependencies. Starts everything when no name is given |
| `devfleet status` | Port and health status of each service, plus the process holding the port. While `devfleet up` is running, a FLEET column shows what it knows (starting, crashed, stopped, …), and services without a port show whether their process is running |
| `devfleet start <name...>` | Add services or groups, with their dependencies, to the running `devfleet up` from another terminal. Services that are already running are left alone (`--no-deps`: only check that dependencies are running, `--no-build` skips builds) |
| `devfleet restart <name...>` | Restart services or groups inside the running `devfleet up`, from another terminal. Services with a `build` are rebuilt first (`--no-build` skips it) |
| `devfleet stop <name...>` | Stop services or groups inside the running `devfleet up`; `devfleet restart` brings them back |
| `devfleet logs <name> [-f]` | Show a service's log file |
| `devfleet down` | Stop the running `devfleet up` (if any), the infra containers, and the service containers left by `up --local` (data volumes are kept) |

Options for `up`

| Option | Description |
|---|---|
| `--no-deps` | Don't start dependencies; only check that they are already running |
| `--no-infra` | Leave Docker Compose infrastructure alone |
| `--local a,b` | Run only these services or groups from source, and the others that have a `container` as Docker Compose containers ([hybrid mode](#hybrid-mode)) |
| `--down` | Stop the infra and service containers on exit as well |
| `--no-build` | Skip the services' `build` commands and run what was built last time |
| `-w`, `--watch` | Rebuild and restart a service when its source files change ([watch mode](#watch-mode)) |
| `--only a,b` | Show only these services' logs on screen (all logs are still written to files) |
| `-q`, `--quiet` | Show only status messages on screen |
| `--dry-run` | Print the start plan without running anything |

Common patterns

```bash
devfleet up account-service            # just Eureka + Account (dependencies included automatically)
devfleet up gateway-server -q          # start everything, keep the screen quiet
devfleet up --only account-service     # start everything, watch only Account's logs
devfleet up account-service --no-deps  # Eureka is already running in your IDE debugger
```

### Controlling a running `devfleet up`

`devfleet up` keeps running in its terminal. From any other terminal in the same project you can:

```bash
devfleet start menus-service           # add a service you did not start, with any dependencies not yet running
devfleet restart account-service       # stop it, start it again, wait until it is healthy
devfleet restart core                  # groups work too: dependents stop first, then start in dependency order
devfleet stop menus-service            # stop one service; the rest keep running
devfleet down                          # stop everything, like Ctrl+C in the up terminal, then stop the infra and service containers
```

- `start` lets you begin with `devfleet up core` and add services as you need them, without restarting the ones already running. Services it adds stop with the rest on Ctrl+C or `devfleet down`, and `restart` and `stop` then work on them too.
- `restart` and `stop` only touch the services you name. Services that depend on them keep running, which suits Spring apps that reconnect to Eureka or a Config Server on their own.
- `restart` also works on a service that crashed, failed to start, or was skipped, as long as its dependencies are ready.
- Progress is shown in both terminals, and the command exits with 1 if a service does not become ready.
- `devfleet up` stays open while a service you stopped on purpose could be restarted, so stopping everything with `devfleet stop` does not end it; use Ctrl+C or `devfleet down`.
- The commands talk to `devfleet up` through a local socket keyed by the path of `devfleet.yaml`. Only one `devfleet up` per config file accepts these commands; a second one prints a note and runs without it.
- The socket lives in a directory only you can use: `$XDG_RUNTIME_DIR/devfleet/` when that is set, otherwise `devfleet-<uid>/` in the temp folder, created with mode 700. devfleet refuses a directory that is a symlink, belongs to another user, or is open to group or others, and the socket itself is mode 600. On Windows it is a named pipe.

## Windows

The same `devfleet.yaml` works on Windows: devfleet runs the commands with `cmd.exe` and turns the path of the program into a Windows one, so `./gradlew bootRun` starts `gradlew.bat`. Shell syntax inside a command, such as `VAR=x npm start`, is not translated; use `env` for variables.

- Ctrl+C reaches every service at the same moment, so they shut down together instead of in reverse order. A service still running after `stop_timeout` is ended with everything it started.
- `devfleet stop`, `restart`, `down`, and `--watch` end a service at once, because Windows has no way to ask one background process to shut down. Shutdown hooks don't run then, so a Spring app stays listed in Eureka until its lease expires.

## Configuration (`devfleet.yaml`)

```yaml
env_file: .env                 # environment variables injected into every service
env:                           # extra variables (take precedence over env_file)
  SPRING_PROFILES_ACTIVE: local
restart: on-failure            # default for every service: restart services that crash after becoming ready (default: no)
max_restarts: 3                # automatic restarts in a row before giving up, default 3

infra:                         # services started with `docker compose up -d` before the apps
  compose_file: compose.yaml   # for several files: compose_files: [a.yaml, b.yaml]
  services: [mariadb, redis, kafka]
  stop_on_exit: false
  timeout: 180                 # seconds to wait until containers are healthy (or init containers exit 0)

services:
  eureka-server:
    dir: eurekaServer          # working directory, relative to this file
    cmd: ./gradlew bootRun     # shell command
    port: 8761                 # used for port-conflict checks and shutdown cleanup
    health: http://127.0.0.1:8761/actuator/health

  account-service:
    dir: AccountService
    cmd: ./gradlew bootRun
    port: 7071
    depends_on: [eureka-server]
    env_file: AccountService/.env.local   # optional per-service env file
    health:
      http: http://127.0.0.1:7071/actuator/health
      timeout: 300             # seconds, default 180
    stop_timeout: 20           # seconds to wait after Ctrl+C, default 15
    restart: no                # overrides the top-level restart for this service
    container: account-service # Compose service that runs this app in hybrid mode

groups:
  core: [eureka-server, account-service]
```

When `health` is omitted, the service is ready as soon as `port` accepts connections. With `health: none` it is ready right after it starts.
`health: { tcp: 9090 }` checks another port, and `tcp: true` the service's own; `interval` sets the seconds between checks (default 1). Times are plain numbers of seconds, so write `timeout: 60`, not `60s`. Service names may use letters, digits, and `. _ - @ +`.
A setting devfleet doesn't know is an error, so typos like `depend_on` are caught. Keys starting with `x-` are ignored, so you can keep YAML anchors there and share settings with `<<: *anchor`.
HTTP health checks treat 2xx and 3xx responses as healthy. Spring Actuator returns 503 while a dependency such as the DB is DOWN, so devfleet waits until the service is actually usable.

### Node services

`devfleet init` adds a folder when its `package.json` has a `dev`, `start:dev`, or `start` script (in that order) that runs a server. Scripts that only compile or watch, such as `tsc -w` or `tsup --watch`, don't count, and neither does a root script that only starts other packages (`turbo`, `nx`, `lerna`, `pnpm -r`, `npm run dev --workspaces`, or `concurrently` with one command per child folder).

The package manager comes from `packageManager` or the lockfile, looking from the service's folder up to the project root.

The port is filled in only when something in the project says so:

1. `--port`, `-p`, or `PORT=` in the script
2. `PORT` in the service's own `.env`, or in its Compose `environment` (not for tools that ignore `PORT`, such as Vite)
3. the framework's config file (`vite.config.ts`, `nuxt.config.ts`, `angular.json`, …), then its default, such as 3000 for Next and 5173 for Vite
4. for other servers (NestJS, Express, Fastify, …), the port passed to `listen()` in the entry file: the file the script runs, `src/main.ts` (or `nest-cli.json`) for `nest start`, or `main` in `package.json`. A number such as `listen(3000)` or `listen(process.env.PORT ?? 3000)` counts; a port that comes from a config object or another file doesn't, and neither does a file with several different ports
5. the container side of the port mapping in `compose.yaml`

Otherwise `init` leaves `port` out and writes a comment in its place. Without a port, devfleet can't tell when the service is ready, so add it yourself. `init` also warns when a Node service ends up on the same port as another service.

The root `.env` is injected into every service, so a `PORT` in it would move every Node service to that port. In that case `init` writes the port found above into the service's `env`.

### Python services

`devfleet init` adds a folder when it has a `pyproject.toml`, `requirements*.txt`, `Pipfile`, `setup.py`, or `manage.py`, and a FastAPI, Flask, or Django server. Libraries and scripts are skipped.

| Found | Command |
|---|---|
| `manage.py` | `manage.py runserver <port>` |
| an entry file that starts its own server under `if __name__ == "__main__":`, with `uvicorn.run(...)` or `app.run(...)` | that file, such as `python main.py` |
| a FastAPI app object, or a `create_app()` function | `uvicorn main:app --port <port>` |
| a Flask app object, or a `create_app()` function | `flask --app main run --port <port>` |

Entry files are the one the `Dockerfile` command names, then `main.py`, `app.py`, `server.py`, `api.py`, `asgi.py`, `wsgi.py`, and `run.py` in the folder itself, `app`, `api`, `server`, `backend`, and `src`.

The command runs through `uv`, `poetry`, `pdm`, or `pipenv` when the project uses one, and otherwise with the Python in `.venv` or `venv`, looking from the service's folder up to the project root. If there is none, it uses `python3` from `PATH` and `init` warns about it.

The port of a file that starts its own server is read from its code, including a default such as `os.getenv("PORT", "8000")`. When the code computes it in another way, `init` runs the app with the port from the `Dockerfile`, or leaves `port` out with a comment if there is none. For the other commands `init` passes the port itself: the one from the `Dockerfile`, then the container side of the port mapping in `compose.yaml` (ports below 1024 don't count), then 8000, or 5000 for Flask. On macOS, AirPlay Receiver may already use port 5000.

`init` also sets `PYTHONUNBUFFERED: "1"`, because Python holds back `print` output when it isn't writing to a terminal.

### Automatic restarts

Automatic restarts start a service again when it crashes while `devfleet up` is running.
Without them, a service that dies while you work stays down until you notice — usually when a request fails — and run `devfleet restart` yourself.

They are off by default. Turn them on for every service at the top level, and override per service:

```yaml
restart: on-failure     # every service: start it again when it crashes after becoming ready
max_restarts: 3         # optional: restarts in a row before giving up, default 3

services:
  eureka-server:
    restart: no         # but never this one
  account-service:
    max_restarts: 5     # and give this one more tries
```

A crash then looks like this in the `devfleet up` terminal, and the service is ready again a moment later:

```
✖ account-service exited (code 1)
! account-service restarting in 1s (attempt 1/3)
```

Turn them on when crashes are transient and a fresh start fixes them:

- a dropped connection to the DB, Eureka, or a Config Server that makes the app exit
- a service that occasionally runs out of memory after running for a long time
- a backend you leave running all day, or one that frontend developers only consume, where nobody watches its logs

Leave them off when you want to see the crash: while you debug why a service dies, an automatic restart only gets in the way.
They do not help with a bug that crashes the service every time either; devfleet gives up after `max_restarts` tries in a row.

How it works:

- devfleet waits 1 second before the first restart, then twice as long before each further restart in a row (2s, 4s, …, at most 30s).
- After `max_restarts` restarts in a row it gives up and leaves the service as crashed. A service that stayed up for a minute before crashing gets its full `max_restarts` again.
- Services that depend on the crashed one keep running. If its own dependencies are not ready when the restart is due, that attempt fails and counts toward `max_restarts`.
- Failures during the first start (exiting before becoming ready, or a health check timeout) are not retried: they usually mean a configuration problem.
- `devfleet stop` or `devfleet restart` from another terminal cancels a pending automatic restart and takes over, so you can stop a service that keeps crashing. `devfleet status` shows how many times each service was restarted.

### Watch mode

`devfleet up --watch` restarts a service when its files change. Services with a `build` (jar mode) are rebuilt first and watched by default. Others are watched only if you ask for it, because tools such as Vite reload on their own:

```yaml
services:
  account-service:
    dir: AccountService
    build: ./gradlew bootJar
    jar: build/libs/*.jar
    watch: [src, build.gradle, ../common/src]   # optional, relative to dir; replaces the default paths
  worker:
    cmd: node worker.js
    watch: lib               # no build, so a change only restarts it
  batch:
    build: ./gradlew bootJar
    jar: build/libs/*.jar
    watch: false             # never restart this one
```

- The default paths, also used by `watch: true`, are `src`, `pom.xml`, and the Gradle files (`build.gradle`, `settings.gradle`, their `.kts` versions, and `gradle.properties`) in the service's `dir`. List shared modules yourself, as above.
- devfleet compares modification times about twice a second instead of relying on file events, so it also works on mounted folders. With many files it checks less often to keep CPU use low.
- A change is picked up once the files have stopped changing, so saving several files starts one build. A change made during a build or while the service is starting begins another round instead of waiting for the health check to time out.
- The Gradle daemon the builds use stays in memory (about 0.6 GB) until `devfleet up` ends, which cut the time from saving to running the new code from 7 to 4 seconds in a small Spring Boot app. Set `gradle_daemon: stop` if memory matters more.
- If the build fails, the running process stays up until the next change. If it was the first build that failed, `devfleet up` stays open, and fixing the code also starts the services that were skipped because of it.
- Services that depend on the restarted one keep running, as with `devfleet restart`. A service you stopped with `devfleet stop` stays stopped.
- Hidden files, `*.log`, `node_modules`, and folders named `generated` are ignored, and so are `build`, `target`, `out`, `dist`, `bin`, and `logs` outside `src`. If your build writes anywhere else in a watched folder, narrow `watch` or the service keeps restarting.

### Hybrid mode

If your Compose file can also run the apps, start only the ones you are editing from source:

```bash
devfleet up --local account-service        # Account from source, everything else in containers
devfleet up --local account-service,core   # several services or groups
```

Each service names its Compose service with `container`, which `init` fills in for apps that Compose builds. `--local` then runs the services you name from source and the others that have a `container` with `docker compose up`. A service without a `container` always runs from source, and without `--local` everything does.

Containers take part in everything else: dependency order, health checks, logs, `status`, `restart`, and `stop`. A few things differ:

- They stay up when `devfleet up` ends, like the infra, so the next start is quick. `devfleet down` stops them, and so do `--down` and `infra.stop_on_exit`. If you later run one of them from source, devfleet stops its container first.
- Compose builds an image only when it is missing. After changing a service that runs in a container, run `docker compose build <name>`. `build` and `--watch` apply only to the services running from source.
- To move a service between source and container, end `devfleet up` and start it again with another `--local`.

So that both sides find each other, devfleet writes `.devfleet/compose.containers.json` and passes it to Compose after your own files, which it does not change. Containers reach a service running from source under its Compose name, as long as the name appears in their environment, command, or `depends_on`. In projects that use Eureka, devfleet sets `EUREKA_INSTANCE_HOSTNAME` to a `*.localhost` name that works both on your machine and inside the containers. Consul and Nacos addresses are not adjusted. A `port` that Compose does not publish is published on `127.0.0.1`; keep the port the same inside and outside the container, because Eureka hands out the inside one.

Hybrid mode has been tried with Docker Desktop on macOS. On Linux, containers can only reach a service running from source when it listens on more than `127.0.0.1`.

### Jar mode

`bootRun` keeps a Gradle daemon busy for as long as the app runs, so nine services mean nine daemons on top of nine apps (see the notes below).
In jar mode devfleet builds each app once and runs the jar with `java -jar`:

```bash
devfleet init --jar     # generate build + jar instead of cmd: ./gradlew bootRun
```

```yaml
java_opts: -XX:TieredStopAtLevel=1    # JVM options for every jar service, placed before -jar

services:
  account-service:
    dir: AccountService
    build: ./gradlew bootJar          # runs before the service starts
    jar: build/libs/*.jar             # relative to dir; the newest match wins, *-plain.jar is skipped
    java_opts: -Xmx512m               # optional, this service only; comes after the top-level ones and wins
    port: 7071

  menus-service:                      # a module of a multi-module build
    dir: apps/menus                   # the app runs from its own folder
    build:
      cmd: ./gradlew :apps:menus:bootJar
      dir: .                          # but is built from the root project
    jar: build/libs/*.jar
```

- **One build at a time.** Builds start right away in dependency order, while infra and dependencies are still coming up, but only one runs at a time (`build_concurrency`, default 1). A service whose dependency fails has its build cancelled, and a service that is already running (in your IDE, say) is reused without building. Gradle then reuses one daemon for the builds (when the projects use the same Gradle version and JVM) instead of keeping one busy per service. Raise `build_concurrency` to build faster with more daemons.
- **The build daemon is stopped when the builds are done.** An idle Gradle daemon stays in memory for three hours, so once no build is running or waiting, devfleet stops the daemons its builds used (about 0.6 GB each even for a small project). Builds get their own daemon registry under `.devfleet/gradle-daemons` through `GRADLE_OPTS`, so the daemons your IDE or a `bootRun` service uses are never shared with them and never stopped. The cost is a cold daemon on each `devfleet restart` build. With `--watch`, the daemon stays while a service with a `build` is watched, so rebuilds are faster, and it is stopped when `devfleet up` ends. Set `gradle_daemon` at the top level to choose yourself: `stop` stops it after every build, also with `--watch`, and `keep` uses the usual Gradle daemon and never stops it. Checked with Gradle 7.6, 8.14, and 9.5; with a Gradle version that ignores the registry setting, builds use the usual daemons and devfleet stops none.
- **`devfleet restart` rebuilds first.** Edit the code, run `devfleet restart account-service`, and devfleet builds the new jar while the old one keeps serving, then swaps them. If the build fails, the running process is left alone. `devfleet restart --no-build` restarts without building, and `devfleet up --no-build` starts from the jars built last time. Automatic restarts after a crash never rebuild.
- **A copy runs, not the build output.** devfleet copies the jar to `.devfleet/jars/<service>.jar` and runs that, so a build can overwrite `build/libs` while the service is running. On APFS (macOS), btrfs, and XFS the copy is a copy-on-write clone that takes no extra disk space; elsewhere it is a plain copy.
- **Java comes from `JAVA_HOME`** when it is set (in your shell, `env`, or `env_file`), otherwise from `PATH`.
- `build` works without `jar` too: any service can run a build command before its `cmd`.
- **Most of the memory left is the apps, so trim them with `java_opts`.** `bootRun` starts apps with `-XX:TieredStopAtLevel=1` (Spring Boot's optimized launch) and `java -jar` does not, so `init --jar` puts it in the top-level `java_opts`. Capping the heap saves far more: add `-Xmx256m -XX:+UseSerialGC` there if your apps fit in that heap, and raise it for the services that need more. Use `java_opts` rather than `JAVA_TOOL_OPTIONS` in `env`: builds get `env` too, and a 256 MB heap limit would reach the Gradle daemon. Without a cap, each JVM may grow its heap to a quarter of the machine's memory, so on a 16 GB laptop nine apps could take far more than it has; `devfleet up` warns when the uncapped jar services are many for the machine's memory.
- **Measured in the 9-service project above** (Java memory one minute after everything was ready): `bootRun` used 7.1 GB, of which 4.5 GB were Gradle daemons and wrapper clients. Jar mode used 3.8 GB, 3.5 GB with `-XX:TieredStopAtLevel=1`, and 2.6 GB with `-Xmx256m -XX:+UseSerialGC -XX:TieredStopAtLevel=1`. After shutdown, `bootRun` left two idle daemons (0.85 GB); jar mode left nothing.
- **OpenJ9 halves the memory.** Point `JAVA_HOME` at an OpenJ9 JDK such as IBM Semeru (in `env`, for example) and nothing else changes: devfleet detects OpenJ9 from `java -version` and adds `-Xshareclasses:name=devfleet,cacheDir=.devfleet/j9cache,nonfatal` (one class cache, given as an absolute path, shared by every service) and `-Xtune:virtualized`. Your own `-Xshareclasses` or `-Xtune:` in `java_opts` replace them, and `-Xshareclasses:none` turns sharing off. HotSpot-only `-XX:` options are ignored by OpenJ9. In the same project the Java memory, counting shared pages once, went from 3.3 GB (HotSpot, `-XX:TieredStopAtLevel=1`) and 2.4 GB (HotSpot with a 256 MB heap cap) to 1.7 GB, with startup a few seconds slower. The cache takes about 64 MB on disk and can be deleted at any time; `nonfatal` lets the apps start without it if it can't be used.
- **Under load the three set-ups stay close once warm.** In the same project, ApacheBench sent 10,000 requests at a concurrency of 20 to two endpoints through the gateway, after a warmup: a list query that reads the database (`/foodmaterials`) and an authenticated lookup (`/auth/me`).

  | | HotSpot, `TieredStopAtLevel=1` | HotSpot, 256 MB heap cap | OpenJ9 |
  |---|---|---|---|
  | `/foodmaterials` requests/s | 3,050 | 3,949 | 3,299 |
  | `/foodmaterials` p50 / p95 / p99 | 6 / 11 / 15 ms | 5 / 7 / 10 ms | 5 / 9 / 17 ms |
  | `/auth/me` requests/s | 8,108 | 7,174 | 8,016 |
  | `/auth/me` p50 / p95 / p99 | 2 / 5 / 10 ms | 2 / 5 / 12 ms | 2 / 5 / 9 ms |
  | Java memory idle → under load | 2.9 → 3.4 GB | 2.4 → 2.4 GB | 1.7 → 1.8 GB |

  OpenJ9 warms up more slowly: over the first few thousand requests it served 15–37% fewer requests per second than HotSpot, then caught up. Without a heap cap HotSpot grew by about 540 MB under load and still held it a minute later; with the cap it grew by 60 MB and OpenJ9 by 90 MB. None of the 32,000 requests failed. These are single runs with ApacheBench on the same laptop as the services, so read them as a rough comparison, not a benchmark.
- If your build uses Kotlin, `kotlin.compiler.execution.strategy=in-process` in `gradle.properties` keeps the Kotlin compiler from starting a daemon of its own.

### Notes for Gradle `bootRun`

- **The health timeout includes compile time.** On a cold start (no Gradle daemon, nothing compiled yet) every service starts its own daemon and compiles before the app boots. In the 9-service project above, the slowest service took about 20 seconds from a cold start, well within the 180-second default. Raise `health.timeout` for large modules.
- **Each `bootRun` keeps a Gradle daemon busy.** A running `bootRun` occupies its daemon, so N services mean N daemons in addition to N application JVMs. In the same project this came to about 3.3 GB for the daemons and 3.1 GB for the apps and wrapper clients. If memory is tight, start only what you need (`devfleet up account-service`), or run the remaining services as Compose containers. Run `./gradlew --stop` afterwards to release the daemons, or use [jar mode](#jar-mode).

## Example

Try it without Spring:

```bash
cd examples/demo
node ../../dist/cli.js up
```

## Development

devfleet is written in TypeScript. Tests and the demo's fake services run directly through Node's type stripping, without a build step, so development requires **Node.js 22.18 or later**.

```bash
npm run typecheck   # type-check src and test
npm test            # run the .ts tests with node --test
npm run build       # produce dist/
```

| File | Responsibility |
|---|---|
| `src/cli.ts` | Commands and output |
| `src/args.ts` | Argument parsing |
| `src/config.ts` | Reading and validating `devfleet.yaml` and `.env` |
| `src/graph.ts` | Target resolution, cycle detection, start waves |
| `src/runner.ts` | Service state, start/restart/stop in dependency order, shutdown |
| `src/services.ts`, `src/process.ts` | Launching, health-checking, and stopping one service process |
| `src/builds.ts`, `src/gradle.ts` | Build commands and the Gradle daemons they use |
| `src/java.ts` | Finding jars and building the `java -jar` command |
| `src/auto-restart.ts` | Automatic restarts after a crash |
| `src/watch.ts` | Source change detection for `up --watch` |
| `src/control.ts` | Control socket between `devfleet up` and `start`/`restart`/`stop`/`status`/`down` |
| `src/infra.ts` | Docker Compose infra startup and readiness |
| `src/containers.ts` | Services that run as Compose containers with `up --local` |
| `src/init.ts` | Project analysis: folder walk, Compose matching, and the generated `devfleet.yaml` |
| `src/stack.ts` | What a language's detector takes and returns |
| `src/spring.ts` | Spring Boot apps (Gradle, Maven) |
| `src/node.ts`, `src/node-script.ts`, `src/node-listen.ts` | Node services: package manager and port, what a `package.json` script really starts, and the port its entry file passes to `listen()` |
| `src/python.ts`, `src/python-source.ts` | Python services: virtual environment, command, and port, and the app object and port in the code |
| `src/detectors.ts` | Spring Cloud server detection rules (Config, Eureka, Consul, Nacos) |
| `src/health.ts`, `src/ports.ts` | Health checks and port ownership |
| `src/logger.ts` | Colored, prefixed logs and log files |

### Architecture

The diagrams follow the [C4 model](https://c4model.com/), zooming in one level at a time, plus a sequence diagram for `devfleet restart`.

**Level 1: System context.** devfleet sits between the developer and the tools it drives: the service processes, the build tool (Gradle or Maven), and Docker Compose.

![C4 level 1: system context](docs/architecture/c4-1-system-context.svg)

**Level 2: Containers.** A running `devfleet up` is a supervisor process. The `start`, `restart`, `stop`, `status`, and `down` commands run as separate CLI processes and reach it through a local control socket. Both processes derive the socket path from the path of `devfleet.yaml`.

![C4 level 2: containers](docs/architecture/c4-2-container.svg)

**Level 3: Components of `devfleet up`.** `serveControl` passes each request to a handler in `cmdUp`. The handler calls `Fleet` and subscribes to the `Logger` so progress lines go back to the client.

![C4 level 3: components of devfleet up](docs/architecture/c4-3-component.svg)

`Fleet` (`src/runner.ts`) plans the run and handles shutdown and the `start`, `restart`, and `stop` requests. It hands the rest to smaller modules: `builds.ts` runs build commands and stops the Gradle daemons they used, `services.ts` starts, checks, and stops one service process, `auto-restart.ts` schedules automatic restarts, `watch.ts` looks for changed files, `infra.ts` brings up the infra containers, and `containers.ts` runs services as Compose containers for `up --local`.

**`devfleet restart` sequence.** Services with a `build` are built first, and one whose build fails keeps its running process. The rest stop in reverse wave order (dependents first) and start again in wave order, each one only once its dependencies are ready. The client receives progress lines while this runs, then a single result line.

![Sequence diagram of devfleet restart](docs/architecture/restart-sequence.svg)

### Adding a detection rule

Add one object to `RULES` in `src/detectors.ts` and `init` will recognize a new Spring component. Rules only look at Spring Boot apps.

```ts
{
  id: 'zookeeper',
  label: 'Zookeeper',
  infraImage: /zookeeper/,                                   // find the server by compose service name or image
  uses: (app) => /spring-cloud-starter-zookeeper/.test(app.buildText),
}
```

If the server is a Spring Boot app in the same project, add `serves: (app) => ...` so the server app can be recognized.
Rules are applied in array order, and a dependency that would create a cycle with an earlier rule is not added.

To detect another language, write a `Stack` (see `src/node.ts`) and add it to `STACKS` in `src/init.ts`.

## Roadmap

- [x] Detect Node services (`package.json`)
- [x] Detect Python services (FastAPI, Flask, Django)
- [ ] Detect Go services (`go.mod`)
- [x] Jar mode: build once with `bootJar` and run `java -jar`, so Gradle daemons don't stay resident per service
- [x] `devfleet restart <name>` to restart one running service from another terminal
- [x] `devfleet start <name>` to add services to a running `devfleet up`
- [x] Restart a service when its files change (`--watch`)
- [x] Hybrid mode: run most services as Compose containers and only the ones you are editing locally
- [x] Windows support

## License

MIT
