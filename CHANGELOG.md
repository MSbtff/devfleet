# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `devfleet up --watch` (`-w`) rebuilds and restarts a service when its source files change. Services with a `build` are watched by default; `watch` (`true`, `false`, or a list of paths) changes the paths or turns it on for other services. The running process is kept when the build fails, and a new change replaces a restart that is still waiting for its health check.
- `devfleet start <name...>` adds services or groups to the running `devfleet up` from another terminal, together with their dependencies that are not running yet, in dependency order and after their builds. Services already running are left alone, and stopped, failed, or crashed ones are started again. `--no-deps` only checks once that the dependencies are running, and `--no-build` skips the builds. `restart` and `stop` on a service outside the run now suggest `devfleet start`.

- `devfleet init` finds Node services from `package.json`, next to the Spring Boot apps. It picks the `dev`, `start:dev`, or `start` script that runs a server, uses the project's package manager (npm, pnpm, yarn, bun), and skips libraries and workspace roots that only start their children. Compose `build` folders, `depends_on`, and infra apply to them too. The port comes from the script, the service's `.env`, Compose, the framework's config or default, or a number passed to `listen()` in the entry file, as in a NestJS `main.ts`; when there is none, `port` is left out with a comment instead of guessed. `init` warns when a Node service shares a port with another service. `init --jar` keeps Node services on `cmd`.
- `devfleet init` finds Python services too: FastAPI, Flask, and Django servers in folders with a `pyproject.toml`, `requirements*.txt`, `Pipfile`, `setup.py`, or `manage.py`. It runs them through uv, Poetry, PDM, Pipenv, or the project's `.venv`, and warns when there is no virtual environment. The port comes from the code, the `Dockerfile`, Compose, or the framework's default.

- `restart: on-failure` and `max_restarts` (top level or per service): a service that exits on its own after becoming ready is started again after 1s, 2s, 4s, … (at most 30s), up to `max_restarts` times in a row (default 3). A service that stayed up for a minute gets its full budget again.
- `devfleet stop` and `devfleet restart` cancel a pending automatic restart and take over.
- `devfleet status` shows how many times the running `devfleet up` restarted each service.
- Jar mode: `build`, `jar`, and `java_opts` per service. devfleet runs the build before starting the service, then runs a copy of the newest matching jar (skipping `*-plain.jar`) with `java -jar`, using `JAVA_HOME` when it is set. `build` also works on its own before any `cmd`, and takes `{ cmd, dir }` to build a module from the root project.
- Builds run one at a time by default (`build_concurrency`), so Gradle reuses one daemon. They start right away in dependency order, alongside the infra, and are cancelled when a dependency fails. A service that is already running is reused without building it.
- `devfleet init --jar` generates jar-mode settings for Gradle (`bootJar`) and Maven (`package`) apps, including multi-module projects, with a top-level `java_opts: -XX:TieredStopAtLevel=1`, which `bootRun` also uses.
- Top-level `java_opts` apply to every jar service, followed by the service's own `java_opts`. Unlike `JAVA_TOOL_OPTIONS` in `env`, they don't reach the builds. Multi-line values are joined into one line.
- `devfleet restart` rebuilds services that have a `build` before stopping them, and leaves the running process alone when the build fails. `devfleet restart --no-build` and `devfleet up --no-build` skip builds.
- Once no build is running or waiting, devfleet stops the Gradle daemons its builds used instead of leaving them idle in memory for three hours. Builds use their own daemon registry under `.devfleet/gradle-daemons`, so daemons used by an IDE or a `bootRun` service are not touched. With `--watch`, the daemon stays until `devfleet up` ends so rebuilds are faster. `gradle_daemon: stop` stops it after every build even then, and `gradle_daemon: keep` never stops it.
- The jar copy in `.devfleet/jars` is a copy-on-write clone where the file system supports it (APFS, btrfs, XFS), so it takes no extra disk space.
- When `java` is OpenJ9 (IBM Semeru), jar services get `-Xshareclasses` with one class cache in `.devfleet/j9cache` shared by all of them, plus `-Xtune:virtualized`, unless `java_opts` set their own. In a 9-service project this cut Java memory from 3.3 GB to 1.7 GB.
- `devfleet up` warns when many jar services run without a heap limit for the machine's memory, since each JVM may otherwise grow to a quarter of it.
- Windows support, tested in CI. Stopping a service ends the server and everything it started; before, only the shell around it ended and the server kept its port. devfleet finds the process that holds a port, and runs `./gradlew`-style commands from a `devfleet.yaml` shared with macOS and Linux users. `init` writes paths with `/`.
- Hybrid mode: `devfleet up --local <names>` runs only those services or groups from source, and the others that have a `container` (their Compose service name, filled in by `init`) as Docker Compose containers. Containers share the dependency order, health checks, logs, `status`, `restart`, and `stop`. They stay up when `devfleet up` ends, and `devfleet down` or `up --down` stops them. In Eureka projects, services in containers and services from source can call each other.
- `devfleet logs` works where there is no `tail` command, as on Windows.

### Fixed

- `devfleet status` shows a service without a port as running, with its PID, while the running `devfleet up` has its process, and as stopped when it doesn't. It used to show `? no port` either way.
- `devfleet status` no longer counts an automatic restart that `devfleet stop`, `restart`, or shutting down cancelled while it was waiting.
- After `devfleet stop <name>`, shutting down no longer kills whatever later took over that service's port, such as the same app started from an IDE.
- `devfleet stop` and `restart` no longer wait up to the health timeout (180s by default) when a service is in the middle of an automatic restart.
- Shutting down while a service was about to start no longer leaves that process running in the background.
- `stop_timeout`, `health.timeout`, `health.interval`, `health.tcp`, `health.http`, `infra.timeout`, and `build_concurrency` are checked when the config is read. Values like `15s` used to become NaN, so a stop or a health check could wait forever. `health: { tcp: true }` now means the service's port.
- Service names may use only letters, digits, and `. _ - @ +`. A `/` used to crash `devfleet up` on the log file path, and a space made the service unreachable by `devfleet restart` and `stop`. A service can't be named `infra` when `infra:` is set.
- `devfleet restart` from another terminal now shows the last lines of a service that failed, not only the header.
- If the control socket can't be opened, `devfleet up` keeps running without it instead of exiting and leaving the services behind.
- `devfleet up` exits with code 1 when a service crashed during startup and the rest were already running elsewhere, and keeps running while a service waits for an automatic restart.
- `.env` values in quotes may be followed by a `# comment`.
- Waiting no longer leaves a listener behind on every poll, and a health check that passes during shutdown no longer marks the service ready.
- `devfleet init` names services after non-English folders too (`결제서비스` used to become an empty name, which made the generated config invalid), numbers repeated names `api`, `api-2`, `api-3` instead of `api-2-2`, and quotes values such as `true`, `null`, or `123` so they stay strings. A build file it can't read is skipped instead of stopping `init`.
- Unknown options are errors instead of being ignored, so a typo like `devfleet up --nobuild` no longer builds anyway. `--only --quiet` and `--config=` report the missing value instead of taking `--quiet` or an empty path.
- `devfleet toString` and other built-in object names are reported as unknown commands instead of exiting 0.
- `devfleet logs` and `devfleet down` explain that `tail` or `docker` could not be run instead of printing a stack trace.
- Unknown settings in `devfleet.yaml` are errors and suggest the closest one, so `depend_on` or `health: { url: … }` are no longer ignored. Keys starting with `x-` are allowed, and YAML `<<: *anchor` merges now apply instead of being dropped.
- Settings of the wrong type are errors instead of being converted: `port: true` used to become port 1, `infra.stop_on_exit: "false"` meant true, and a mapping under `cmd`, `dir`, `env`, or `log_dir` became `[object Object]`. `health` URLs must be valid, `health.http` and `health.tcp` can't both be set, `java_opts` on a `cmd` service is reported, and times over 2147483 seconds, which made Node fire the timer at once, are rejected.
- A service or group named after a built-in object property such as `constructor` or `toString` is looked up correctly: `depends_on: [constructor]` used to pass the check and `devfleet up constructor` crashed.
- Escapes in double-quoted `.env` values are read once, so `\\n` stays a backslash and `n`.

## [0.2.0] - 2026-11-20

### Added

- `devfleet restart <name...>` and `devfleet stop <name...>`: restart or stop services and groups inside a running `devfleet up` from another terminal. Restarts stop dependents first and start in dependency order, and work on crashed, failed, or skipped services too.
- A local control socket that `devfleet up` listens on, so other commands can reach it.

### Changed

- `devfleet status` shows a FLEET column with what the running `devfleet up` knows about each service.
- `devfleet down` also stops a running `devfleet up` before stopping the infra containers, and no longer fails when no infra is configured but an `up` was stopped.
- `devfleet up` no longer exits while a service stopped with `devfleet stop` could still be restarted.

### Security

- The control socket moved from a predictable name in the shared temp folder to a per-user directory: `$XDG_RUNTIME_DIR/devfleet/` when set, otherwise `<tmpdir>/devfleet-<uid>/` with mode 700. Both `devfleet up` and the commands that connect to it refuse the directory if it is a symlink, is owned by another user, or is accessible to group or others, so another local user can no longer plant a socket that `restart`, `stop`, `status`, or `down` would talk to. The socket is set to mode 600, and a stale socket is only removed when it belongs to the current user.
- Text received over the control socket has control characters (C0 except tab, DEL, and C1) removed before it is printed, so it cannot inject ANSI/OSC escape sequences into the terminal. `devfleet up` rejects `restart` and `stop` requests whose names are not plain service names before logging them.

## [0.1.0] - 2026-11-18

First public release.

### Added

- `devfleet up`: start services in dependency order, wait for HTTP/TCP health checks, start independent services in parallel, and stop everything in reverse order on Ctrl+C.
- Graceful shutdown that escalates SIGINT → SIGTERM (after `stop_timeout`) → SIGKILL until the whole process group has exited, so nothing is left behind when the shell exits first (as dash does on Linux) or a service ignores signals. A second Ctrl+C forces an immediate stop.
- Docker Compose infra startup that treats one-shot init containers exiting with code 0 as ready.
- Failure propagation: a service that dies during startup shows its last log lines, and its dependents are skipped.
- Port conflict reporting with the owning PID, and reuse of an already-running healthy service.
- Cleanup of processes left outside the process group (such as JVMs forked by the Gradle daemon) by port.
- `devfleet init`: detect Spring Boot apps (Gradle/Maven, single and multi-module), ports, Actuator health URLs, `.env` placeholders, and Compose `depends_on`.
- Spring Cloud detection rules for Config Server, Eureka, Consul, and Nacos, with cycle-safe ordering.
- `devfleet status`, `devfleet logs`, `devfleet down`, groups, `--no-deps`, `--only`, `--quiet`, and `--dry-run`.
- English CLI messages, help text, and generated `devfleet.yaml` comments.
- End-to-end tests for the CLI and the stop, crash, and health-timeout paths, run on Linux and macOS with Node 22 and 24, plus a Node 20 runtime check of the packed tarball.

[Unreleased]: https://github.com/MSbtff/devfleet/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/MSbtff/devfleet/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/MSbtff/devfleet/releases/tag/v0.1.0
