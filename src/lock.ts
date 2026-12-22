import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./job-store.js";

export interface RunnerLockRecord {
  readonly pid: number;
  readonly hostname: string;
  readonly startedAt: string;
  readonly refreshedAt: string;
  readonly runId: string;
}

export class LockHeldError extends Error {
  readonly holder: RunnerLockRecord;

  constructor(holder: RunnerLockRecord) {
    super(
      `Runner lock already held by pid ${String(holder.pid)} on ${holder.hostname} (runId=${holder.runId}, startedAt=${holder.startedAt})`
    );
    this.name = "LockHeldError";
    this.holder = holder;
  }
}

export interface AcquireLockOptions {
  readonly stateDir: string;
  readonly runId: string;
  readonly pid?: number;
  readonly hostname?: string;
  readonly clock?: () => Date;
  readonly isPidAlive?: (pid: number) => boolean;
}

export interface AcquiredLock {
  readonly lockFilePath: string;
  readonly record: RunnerLockRecord;
  readonly staleTakenOver?: RunnerLockRecord;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function readLockFile(lockFilePath: string): RunnerLockRecord | undefined {
  if (!existsSync(lockFilePath)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockFilePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.pid !== "number" ||
      typeof obj.hostname !== "string" ||
      typeof obj.startedAt !== "string" ||
      typeof obj.refreshedAt !== "string" ||
      typeof obj.runId !== "string"
    ) {
      return undefined;
    }
    return {
      pid: obj.pid,
      hostname: obj.hostname,
      startedAt: obj.startedAt,
      refreshedAt: obj.refreshedAt,
      runId: obj.runId
    };
  } catch {
    return undefined;
  }
}

/**
 * Acquire the single-instance lock under `<stateDir>/runner.lock.json`.
 * Refuses if the existing holder PID is alive; takes over cleanly if dead.
 */
export function acquireRunnerLock(options: AcquireLockOptions): AcquiredLock {
  const lockFilePath = join(options.stateDir, "runner.lock.json");
  const pid = options.pid ?? process.pid;
  const host = options.hostname ?? osHostname();
  const clock = options.clock ?? (() => new Date());
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;

  const existing = readLockFile(lockFilePath);
  if (existing !== undefined && isPidAlive(existing.pid)) {
    throw new LockHeldError(existing);
  }

  const nowIso = clock().toISOString();
  const record: RunnerLockRecord = {
    pid,
    hostname: host,
    startedAt: nowIso,
    refreshedAt: nowIso,
    runId: options.runId
  };

  writeFileAtomic(lockFilePath, `${JSON.stringify(record, null, 2)}\n`);

  return {
    lockFilePath,
    record,
    ...(existing !== undefined ? { staleTakenOver: existing } : {})
  };
}

/**
 * Refresh the lock timestamp while owned by the current runId/pid.
 */
export function refreshRunnerLock(
  lockFilePath: string,
  runId: string,
  pid: number = process.pid,
  clock: () => Date = () => new Date()
): boolean {
  const current = readLockFile(lockFilePath);
  if (current?.runId !== runId || current.pid !== pid) {
    return false;
  }
  const updated: RunnerLockRecord = {
    ...current,
    refreshedAt: clock().toISOString()
  };
  writeFileAtomic(lockFilePath, `${JSON.stringify(updated, null, 2)}\n`);
  return true;
}

/**
 * Release the single-instance lock if still owned by this runId/pid.
 */
export function releaseRunnerLock(
  lockFilePath: string,
  runId: string,
  pid: number = process.pid
): boolean {
  const current = readLockFile(lockFilePath);
  if (current?.runId !== runId || current.pid !== pid) {
    return false;
  }
  try {
    unlinkSync(lockFilePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

