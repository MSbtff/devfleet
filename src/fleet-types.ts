import type { ChildProcess } from 'node:child_process';
import type { Logger, Output } from './logger.ts';
import type { Config, Service } from './types.ts';

export type Status =
  | 'waiting'
  | 'building'
  | 'starting'
  | 'ready'
  | 'external'
  | 'failed'
  | 'skipped'
  | 'crashed'
  | 'restarting'
  | 'stopping'
  | 'stopped';

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface ServiceState {
  status: Status;
  child?: ChildProcess;
  pid?: number;
  exited?: Promise<ExitInfo>;
  startedAt?: number;
  readySeconds?: string;
  readyAt?: number;
  restarts?: number;
  attempts?: number;
}

export interface Plan {
  targets: string[];
  external: string[];
  waves: string[][];
}

export interface UpOptions {
  deps?: boolean;
  infra?: boolean;
  stopInfra?: boolean;
  quiet?: boolean;
  only?: readonly string[] | null;
  out?: Output;
  color?: boolean;
  externalTimeoutMs?: number;
  restartDelayMs?: number;
  build?: boolean;
  watch?: boolean;
  watchIntervalMs?: number;
  local?: readonly string[] | null;
}

export interface RestartOptions {
  build?: boolean;
  signal?: AbortSignal;
}

export interface StartOptions {
  build?: boolean;
}

export interface StopOptions {
  force?: boolean;
  interrupted?: boolean;
}

export interface SummaryRow {
  name: string;
  status: Status;
  port: number | null;
  pid: number | null;
  readySeconds: string | null;
  logFile: string | null;
  restarts?: number;
  container?: string;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface Fleet {
  plan: Plan;
  state: Map<string, ServiceState>;
  logger: Logger;
  ready: Promise<SummaryRow[]>;
  allExited: Promise<void>;
  summarize(): SummaryRow[];
  watching(): string[];
  restart(names: readonly string[], options?: RestartOptions): Promise<ActionResult>;
  start(names: readonly string[], options?: StartOptions): Promise<ActionResult>;
  stopServices(names: readonly string[]): Promise<ActionResult>;
  stop(options?: StopOptions): Promise<void>;
}

export interface FleetContext {
  readonly config: Config;
  readonly plan: Plan;
  readonly logger: Logger;
  readonly state: Map<string, ServiceState>;
  readonly abort: AbortController;
  readonly stopping: boolean;
  readonly forcing: boolean;
  readonly interrupted: boolean;
  set(name: string, patch: Partial<ServiceState>): void;
  service(name: string): Service;
  serviceEnv(name: string): NodeJS.ProcessEnv;
}
