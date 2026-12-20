import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { defaultIsPidAlive, type RunnerLockRecord } from "./lock.js";
import { findLatestRunId, formatDuration } from "./run-facts.js";
import { hasStopFile } from "./stop.js";

export interface CrewStatusSnapshot {
  readonly lock:
    | {
        readonly state: "alive" | "dead";
        readonly record: RunnerLockRecord;
      }
    | { readonly state: "none" };
  readonly stopFilePresent: boolean;
  readonly latestRunId?: string;
  readonly lastHeartbeatAgeMs?: number;
  readonly jobsByState: {
    readonly completed: number;
    readonly failed: number;
    readonly rejected: number;
    readonly totalInLedger: number;
  };
  readonly currentJob?: {
    readonly jobId: string;
    readonly issueKey: string;
    readonly step: string;
    readonly status: string;
  };
  readonly lastLogLines: readonly string[];
}

function readLockReadOnly(stateDir: string): RunnerLockRecord | undefined {
  const lockPath = join(stateDir, "runner.lock.json");
  if (!existsSync(lockPath)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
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

function countLedgerJobsReadOnly(stateDir: string): number {
  const jobsPath = join(stateDir, "jobs.json");
  if (!existsSync(jobsPath)) {
    return 0;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(jobsPath, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "jobs" in parsed &&
      Array.isArray(parsed.jobs)
    ) {
      return parsed.jobs.length;
    }
    return 0;
  } catch {
    return 0;
  }
}

/**
 * Inspect crew lock, heartbeat age, job counts, active step, and tail log lines.
 * Strictly read-only: never creates, writes, or modifies any file.
 */
export function readCrewStatus(options: {
  readonly stateDir: string;
  readonly runsDir: string;
  readonly clock?: () => number;
  readonly isPidAlive?: (pid: number) => boolean;
}): CrewStatusSnapshot {
  const nowMs = (options.clock ?? (() => Date.now()))();
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const lockRecord = readLockReadOnly(options.stateDir);
  const lock: CrewStatusSnapshot["lock"] =
    lockRecord === undefined
      ? { state: "none" }
      : {
          state: isPidAlive(lockRecord.pid) ? "alive" : "dead",
          record: lockRecord
        };

  const stopFilePresent = hasStopFile(options.stateDir);
  const totalInLedger = countLedgerJobsReadOnly(options.stateDir);
  const latestRunId = findLatestRunId(options.runsDir);

  let completed = 0;
  let failed = 0;
  let rejected = 0;
  let lastHeartbeatAgeMs: number | undefined;
  let currentJob: CrewStatusSnapshot["currentJob"];
  let lastLogLines: string[] = [];

  if (latestRunId !== undefined) {
    const logPath = join(options.runsDir, `${latestRunId}.jsonl`);
    if (existsSync(logPath)) {
      const rawLines = readFileSync(logPath, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0);
      lastLogLines = rawLines.slice(-5);

      for (const line of rawLines) {
        try {
          const rec = JSON.parse(line) as Record<string, unknown>;
          const event = typeof rec.event === "string" ? rec.event : undefined;
          const ts = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : Number.NaN;

          if (event === "run.heartbeat" && Number.isFinite(ts)) {
            lastHeartbeatAgeMs = Math.max(0, nowMs - ts);
          } else if (event === "job.step") {
            const jobId = typeof rec.jobId === "string" ? rec.jobId : "";
            const issueKey = typeof rec.issueKey === "string" ? rec.issueKey : "";
            const step = typeof rec.step === "string" ? rec.step : "";
            const status = typeof rec.status === "string" ? rec.status : "";
            if (jobId && issueKey && step) {
              currentJob = { jobId, issueKey, step, status };
            }
          } else if (event === "job.completed") {
            const outcome = typeof rec.outcome === "string" ? rec.outcome : "";
            if (outcome === "completed") {
              completed += 1;
            } else if (outcome === "rejected") {
              rejected += 1;
            } else if (outcome === "failed") {
              failed += 1;
            }
          }
        } catch {
          // Ignore partial trailing line left by a hard kill.
        }
      }
    }
  }

  return {
    lock,
    stopFilePresent,
    ...(latestRunId !== undefined ? { latestRunId } : {}),
    ...(lastHeartbeatAgeMs !== undefined ? { lastHeartbeatAgeMs } : {}),
    jobsByState: { completed, failed, rejected, totalInLedger },
    ...(currentJob !== undefined ? { currentJob } : {}),
    lastLogLines
  };
}

export function formatCrewStatus(snapshot: CrewStatusSnapshot): string {
  const lines: string[] = [];
  if (snapshot.lock.state === "none") {
    lines.push("Lock: none");
  } else {
    const r = snapshot.lock.record;
    lines.push(
      `Lock: pid ${String(r.pid)} (${snapshot.lock.state}) runId=${r.runId} startedAt=${r.startedAt}`
    );
  }
  lines.push(`STOP file: ${snapshot.stopFilePresent ? "present" : "absent"}`);
  lines.push(`Latest run: ${snapshot.latestRunId ?? "none"}`);
  lines.push(
    `Last heartbeat age: ${snapshot.lastHeartbeatAgeMs !== undefined ? formatDuration(snapshot.lastHeartbeatAgeMs) : "none"}`
  );
  const c = snapshot.jobsByState;
  lines.push(
    `Jobs by state: completed=${String(c.completed)} failed=${String(c.failed)} rejected=${String(c.rejected)} ledgerTotal=${String(c.totalInLedger)}`
  );
  lines.push(
    snapshot.currentJob !== undefined
      ? `Current job: ${snapshot.currentJob.jobId} (${snapshot.currentJob.issueKey}) step=${snapshot.currentJob.step} status=${snapshot.currentJob.status}`
      : "Current job: none"
  );
  lines.push("Last 5 log lines:");
  if (snapshot.lastLogLines.length === 0) {
    lines.push("  (none)");
  } else {
    for (const line of snapshot.lastLogLines) {
      lines.push(`  ${line}`);
    }
  }
  return lines.join("\n");
}

export function runStatusCli(env: NodeJS.ProcessEnv = process.env): string {
  const config = loadConfig(env);
  const snapshot = readCrewStatus({
    stateDir: config.stateDir,
    runsDir: config.runsDir
  });
  return formatCrewStatus(snapshot);
}

const currentFile = fileURLToPath(import.meta.url);
if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === currentFile
) {
  try {
    process.stdout.write(`${runStatusCli()}\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  }
}

