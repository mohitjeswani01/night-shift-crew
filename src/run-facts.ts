import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JobMetadata } from "./types.js";

const FIFTEEN_MIN_MS = 15 * 60 * 1000;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

export interface LogGap {
  readonly from: string;
  readonly to: string;
  readonly durationMs: number;
  readonly exceeds15Min: boolean;
}

export interface JobFact {
  readonly jobId: string;
  readonly issueKey: string;
  readonly rule?: string;
  readonly filePath?: string;
  readonly branchName?: string;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly gateStatus: string;
  readonly outcome:
    | "completed"
    | "rejected"
    | "rejected_by_review"
    | "skipped_needs_permission"
    | "failed"
    | "in_progress";
  readonly retried: boolean;
  readonly durationMs: number;
  readonly reason?: string;
  readonly reviewReasons?: readonly string[];
  readonly startedAt?: string;
  readonly endedAt?: string;
}

export interface NeedsYouItem {
  readonly issueKey: string;
  readonly category: "security" | "failed_job" | "approval";
  readonly reason: string;
  readonly prUrl?: string;
}

export interface SkippedIssueFact {
  readonly issueKey: string;
  readonly reason: string;
}

export interface TimelineEvent {
  readonly timestamp: string;
  readonly event: string;
  readonly label: string;
}

export interface RunFacts {
  readonly runId: string;
  readonly sourceLogPath: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly totalSpanMs: number;
  readonly status: "finished" | "interrupted" | "halted" | "unknown";
  readonly stopReason?: string;
  readonly counts: {
    readonly prsOpened: number;
    readonly gatesPassed: number;
    readonly gatesFailed: number;
    readonly rejected: number;
    readonly rejectedByReview: number;
    readonly skippedNeedsPermission: number;
    readonly failed: number;
    readonly skipped: number;
    readonly needsYou: number;
    readonly retries: number;
    readonly tirionCalls: number;
    readonly resumes: number;
    readonly staleLockTakeovers: number;
    readonly interruptions: number;
    readonly halts: number;
  };
  readonly jobs: readonly JobFact[];
  readonly skippedIssues: readonly SkippedIssueFact[];
  readonly needsYou: readonly NeedsYouItem[];
  readonly crashTimeline: readonly TimelineEvent[];
  readonly nightTimeline: readonly TimelineEvent[];
  readonly whatWentWrong: readonly string[];
  readonly gaps: readonly LogGap[];
  readonly maxGapMs: number;
  readonly heartbeats: {
    readonly seen: number;
    readonly expected: number;
    readonly intervalSec: number;
  };
  readonly timeSplitMs: {
    readonly working: number;
    readonly idle: number;
    readonly cooldown: number;
  };
  readonly tirionTokensTotal?: number;
  readonly meetsSixHourWindow: boolean;
  readonly windowReasons: readonly string[];
}

export interface LoadRunFactsOptions {
  readonly runsDir: string;
  readonly runId?: string;
  readonly stateDir?: string;
  readonly heartbeatIntervalSec?: number;
}

type RawLogRecord = Readonly<Record<string, unknown>>;

function str(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function num(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function parseJsonlRecords(raw: string): RawLogRecord[] {
  const records: RawLogRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        records.push(parsed as RawLogRecord);
      }
    } catch {
      // Skip malformed partial trailing line left by a hard kill.
    }
  }
  return records;
}

function loadLedgerJobs(stateDir: string | undefined): Map<string, JobMetadata> {
  const map = new Map<string, JobMetadata>();
  if (!stateDir) {
    return map;
  }
  const jobsPath = join(stateDir, "jobs.json");
  if (!existsSync(jobsPath)) {
    return map;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(jobsPath, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "jobs" in parsed &&
      Array.isArray(parsed.jobs)
    ) {
      for (const job of parsed.jobs as readonly JobMetadata[]) {
        map.set(job.jobId, job);
      }
    }
  } catch {
    // Missing or unreadable ledger must not break reporting from logs.
  }
  return map;
}

/**
 * Find the newest JSONL run log id inside `runsDir`.
 */
export function findLatestRunId(runsDir: string): string | undefined {
  if (!existsSync(runsDir)) {
    return undefined;
  }
  const files = readdirSync(runsDir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort((a, b) => a.localeCompare(b));
  const latest = files.at(-1);
  return latest ? latest.slice(0, -".jsonl".length) : undefined;
}

function computeGaps(records: readonly RawLogRecord[]): LogGap[] {
  const gaps: LogGap[] = [];
  for (let i = 1; i < records.length; i += 1) {
    const prevTs = str(records[i - 1]?.timestamp);
    const currTs = str(records[i]?.timestamp);
    if (!prevTs || !currTs) {
      continue;
    }
    const prevMs = Date.parse(prevTs);
    const currMs = Date.parse(currTs);
    if (!Number.isFinite(prevMs) || !Number.isFinite(currMs) || currMs < prevMs) {
      continue;
    }
    const durationMs = currMs - prevMs;
    gaps.push({
      from: prevTs,
      to: currTs,
      durationMs,
      exceeds15Min: durationMs > FIFTEEN_MIN_MS
    });
  }
  gaps.sort((a, b) => b.durationMs - a.durationMs);
  return gaps;
}

function computeTimeSplit(records: readonly RawLogRecord[]): {
  working: number;
  idle: number;
  cooldown: number;
} {
  let working = 0;
  let idle = 0;
  let cooldown = 0;
  let activeState: "working" | "idle" | "cooldown" = "working";
  let prevMs: number | undefined;

  for (const rec of records) {
    const ts = str(rec.timestamp);
    const ms = ts ? Date.parse(ts) : Number.NaN;
    if (!Number.isFinite(ms)) {
      continue;
    }
    if (prevMs !== undefined && ms > prevMs) {
      const delta = ms - prevMs;
      if (activeState === "idle") {
        idle += delta;
      } else if (activeState === "cooldown") {
        cooldown += delta;
      } else {
        working += delta;
      }
    }
    prevMs = ms;

    const event = str(rec.event);
    if (event === "run.heartbeat") {
      const hbState = str(rec.state);
      if (hbState === "idle" || hbState === "cooldown" || hbState === "working") {
        activeState = hbState;
      }
    } else if (event === "job.step" || event === "job.completed") {
      activeState = "working";
    }
  }

  return { working, idle, cooldown };
}

interface MutableJobFact {
  jobId: string;
  issueKey: string;
  rule?: string;
  filePath?: string;
  branchName?: string;
  prNumber?: number;
  prUrl?: string;
  gateStatus: string;
  outcome:
    | "completed"
    | "rejected"
    | "rejected_by_review"
    | "skipped_needs_permission"
    | "failed"
    | "in_progress";
  retried: boolean;
  durationMs: number;
  reason?: string;
  reviewReasons?: readonly string[];
  startedAt?: string;
  endedAt?: string;
}

function getOrCreateJob(
  jobs: Map<string, MutableJobFact>,
  jobId: string,
  issueKey: string,
  ledger: Map<string, JobMetadata>
): MutableJobFact {
  let existing = jobs.get(jobId);
  if (existing === undefined) {
    const meta = ledger.get(jobId);
    existing = {
      jobId,
      issueKey,
      ...(meta?.branchName !== undefined ? { branchName: meta.branchName } : {}),
      gateStatus: "NONE",
      outcome: "in_progress",
      retried: (meta?.retryCount ?? 0) >= 1,
      durationMs: 0
    };
    jobs.set(jobId, existing);
  }
  return existing;
}

function buildRunFactsFromRecords(
  runId: string,
  sourceLogPath: string,
  records: readonly RawLogRecord[],
  ledger: Map<string, JobMetadata>,
  defaultHeartbeatIntervalSec: number
): RunFacts {
  const startedAt = str(records[0]?.timestamp) ?? new Date(0).toISOString();
  const endedAt = str(records.at(-1)?.timestamp) ?? startedAt;
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  const totalSpanMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? endMs - startMs
      : 0;

  const jobs = new Map<string, MutableJobFact>();
  const skippedIssues: SkippedIssueFact[] = [];
  const needsYou: NeedsYouItem[] = [];
  const crashTimeline: TimelineEvent[] = [];
  const nightTimeline: TimelineEvent[] = [];
  const whatWentWrong: string[] = [];

  let status: RunFacts["status"] = "unknown";
  let stopReason: string | undefined;
  let skippedCount = 0;
  let tirionCalls = 0;
  let tirionTokens = 0;
  let sawTokens = false;
  let resumes = 0;
  let staleLockTakeovers = 0;
  let interruptions = 0;
  let halts = 0;
  let heartbeatsSeen = 0;
  let heartbeatIntervalSec = defaultHeartbeatIntervalSec;

  for (const rec of records) {
    const ts = str(rec.timestamp) ?? startedAt;
    const event = str(rec.event);

    if (event === "run.started") {
      const cfg = rec.config as RawLogRecord | undefined;
      const hb = num(cfg?.heartbeatIntervalSec);
      if (hb !== undefined && hb > 0) {
        heartbeatIntervalSec = hb;
      }
      nightTimeline.push({ timestamp: ts, event, label: `Run started (${runId})` });
    } else if (event === "run.lock.stale_taken_over") {
      staleLockTakeovers += 1;
      const prevPid = num(rec.previousPid);
      const label = `Stale lock taken over${prevPid !== undefined ? ` (previous pid ${String(prevPid)})` : ""}`;
      crashTimeline.push({ timestamp: ts, event, label });
      nightTimeline.push({ timestamp: ts, event, label });
      whatWentWrong.push(`${ts}: ${label}`);
    } else if (event === "run.interrupted") {
      interruptions += 1;
      status = "interrupted";
      stopReason = str(rec.stopReason) ?? "interrupted";
      const label = `Run interrupted (${stopReason})`;
      crashTimeline.push({ timestamp: ts, event, label });
      nightTimeline.push({ timestamp: ts, event, label });
    } else if (event === "run.halted") {
      halts += 1;
      status = "halted";
      stopReason = str(rec.stopReason) ?? "halted";
      const label = `Run halted (${stopReason})`;
      crashTimeline.push({ timestamp: ts, event, label });
      nightTimeline.push({ timestamp: ts, event, label });
      whatWentWrong.push(`${ts}: ${label}`);
    } else if (event === "run.finished") {
      status = "finished";
      stopReason = str(rec.stopReason) ?? "finished";
      const reportedCalls = num(rec.tirionCalls);
      if (reportedCalls !== undefined) {
        tirionCalls = Math.max(tirionCalls, reportedCalls);
      }
      nightTimeline.push({ timestamp: ts, event, label: `Run finished (${stopReason})` });
    } else if (event === "run.resumed") {
      resumes += 1;
      const jobId = str(rec.jobId) ?? "unknown";
      const issueKey = str(rec.issueKey) ?? "unknown";
      const progress = str(rec.stepProgress) ?? "unknown step";
      const last = str(rec.lastCompletedStep) ?? "none";
      const label = `Resumed ${issueKey} (${jobId}) at ${progress} (last: ${last})`;
      crashTimeline.push({ timestamp: ts, event, label });
      nightTimeline.push({ timestamp: ts, event, label });
    } else if (event === "run.heartbeat") {
      heartbeatsSeen += 1;
      const hbCalls = num(rec.tirionCalls);
      if (hbCalls !== undefined) {
        tirionCalls = Math.max(tirionCalls, hbCalls);
      }
    } else if (event === "planner.completed") {
      skippedCount += num(rec.skippedCount) ?? 0;
      const rawNeedsYou = rec.needsYou;
      if (Array.isArray(rawNeedsYou)) {
        for (const item of rawNeedsYou) {
          if (typeof item === "object" && item !== null) {
            const obj = item as RawLogRecord;
            needsYou.push({
              issueKey: str(obj.issueKey) ?? "unknown",
              category: "security",
              reason: str(obj.reason) ?? str(obj.type) ?? "needs_human_review"
            });
          }
        }
      }
      const rawSkipped = rec.skipped;
      if (Array.isArray(rawSkipped)) {
        for (const item of rawSkipped) {
          if (typeof item === "object" && item !== null) {
            const obj = item as RawLogRecord;
            skippedIssues.push({
              issueKey: str(obj.issueKey) ?? "unknown",
              reason: str(obj.reason) ?? "skipped"
            });
          }
        }
      }
    } else if (event === "job.step") {
      const jobId = str(rec.jobId);
      const issueKey = str(rec.issueKey);
      if (!jobId || !issueKey) {
        continue;
      }
      const job = getOrCreateJob(jobs, jobId, issueKey, ledger);
      if (job.startedAt === undefined) {
        job.startedAt = ts;
      }
      job.endedAt = ts;
      const dur = num(rec.durationMs);
      if (dur !== undefined) {
        job.durationMs += dur;
      }
      const meta = rec.metadata as RawLogRecord | undefined;
      const tokens = num(meta?.tokensTotal);
      if (tokens !== undefined) {
        sawTokens = true;
        tirionTokens += tokens;
      }
      const rule = str(meta?.rule);
      if (rule) {
        job.rule = rule;
      }
      const filePath = str(meta?.filePath);
      if (filePath) {
        job.filePath = filePath;
      }
      const prUrl = str(meta?.prUrl);
      if (prUrl) {
        job.prUrl = prUrl;
      }
      const prNum = num(meta?.prNumber);
      if (prNum !== undefined) {
        job.prNumber = prNum;
      }
      if (str(rec.step) === "fixed" && str(rec.status) === "started") {
        tirionCalls = Math.max(tirionCalls, tirionCalls + 1);
      }
      if (str(rec.status) === "failed") {
        const detail = str(rec.detail) ?? `${str(rec.step) ?? "step"} failed`;
        job.reason = detail;
        whatWentWrong.push(`${ts}: ${issueKey} failed at ${str(rec.step) ?? "step"} (${detail})`);
      }
    } else if (event === "job.completed") {
      const jobId = str(rec.jobId);
      const issueKey = str(rec.issueKey);
      if (!jobId || !issueKey) {
        continue;
      }
      const job = getOrCreateJob(jobs, jobId, issueKey, ledger);
      const outcome = str(rec.outcome);
      if (
        outcome === "completed" ||
        outcome === "rejected" ||
        outcome === "rejected_by_review" ||
        outcome === "skipped_needs_permission" ||
        outcome === "failed"
      ) {
        job.outcome = outcome;
      }
      if (Array.isArray(rec.reviewReasons)) {
        job.reviewReasons = rec.reviewReasons.filter(
          (r): r is string => typeof r === "string"
        );
      }
      job.gateStatus = str(rec.gateStatus) ?? job.gateStatus;
      job.retried = job.retried || rec.retried === true;
      const prNumber = num(rec.prNumber);
      if (prNumber !== undefined) {
        job.prNumber = prNumber;
      }
      const prUrl = str(rec.prUrl);
      if (prUrl !== undefined) {
        job.prUrl = prUrl;
      }
      const reason = str(rec.reason);
      if (reason !== undefined) {
        job.reason = reason;
      }
      job.endedAt = ts;
      if (job.prUrl) {
        nightTimeline.push({
          timestamp: ts,
          event: "pr.completed",
          label: `${issueKey} PR #${String(job.prNumber ?? "?")} (gate: ${job.gateStatus})`
        });
      }
      if (job.outcome === "completed" && job.prUrl) {
        needsYou.push({
          issueKey: job.issueKey,
          category: "approval",
          reason: `Gate ${job.gateStatus} — ready for human review`,
          prUrl: job.prUrl
        });
      } else if (job.outcome === "rejected_by_review") {
        const revReasons =
          job.reviewReasons?.join("; ") ?? job.reason ?? "rejected_by_review";
        skippedIssues.push({
          issueKey: job.issueKey,
          reason: `rejected_by_review: ${revReasons}`
        });
        whatWentWrong.push(
          `${ts}: ${job.issueKey} rejected_by_review (${revReasons})`
        );
      } else if (job.outcome === "skipped_needs_permission") {
        const permReason = job.reason ?? "skipped_needs_permission";
        skippedIssues.push({
          issueKey: job.issueKey,
          reason: permReason
        });
        whatWentWrong.push(`${ts}: ${job.issueKey} ${permReason}`);
      } else if (job.outcome === "failed" || job.outcome === "rejected") {
        needsYou.push({
          issueKey: job.issueKey,
          category: "failed_job",
          reason: job.reason ?? job.outcome,
          ...(job.prUrl !== undefined ? { prUrl: job.prUrl } : {})
        });
        whatWentWrong.push(
          `${ts}: ${job.issueKey} ended ${job.outcome}${job.reason ? ` (${job.reason})` : ""}`
        );
      }
      if (job.retried) {
        whatWentWrong.push(`${ts}: ${job.issueKey} required a gate-failure retry`);
      }
    } else if (event === "review.unavailable") {
      const issueKey = str(rec.issueKey) ?? "unknown";
      const reason = str(rec.reason) ?? "review_unavailable";
      whatWentWrong.push(`${ts}: ${issueKey} deferred (${reason})`);
    } else if (event === "error") {
      const msg = str(rec.message) ?? "error";
      const issueKey = str(rec.issueKey);
      whatWentWrong.push(`${ts}: ${issueKey ? `${issueKey} ` : ""}${msg}`);
    }
  }

  const jobList = [...jobs.values()];
  const prsOpened = jobList.filter((j) => j.prUrl !== undefined).length;
  const gatesPassed = jobList.filter((j) => j.gateStatus === "OK").length;
  const gatesFailed = jobList.filter(
    (j) =>
      j.gateStatus === "ERROR" ||
      j.gateStatus === "WARN" ||
      j.gateStatus === "TIMEOUT"
  ).length;
  const rejectedByReview = jobList.filter(
    (j) => j.outcome === "rejected_by_review"
  ).length;
  const skippedNeedsPermission = jobList.filter(
    (j) => j.outcome === "skipped_needs_permission"
  ).length;
  const rejected = jobList.filter((j) => j.outcome === "rejected").length;
  const failed = jobList.filter((j) => j.outcome === "failed").length;
  const retries = jobList.filter((j) => j.retried).length;

  const gaps = computeGaps(records);
  const maxGapMs = gaps[0]?.durationMs ?? 0;
  const expectedHeartbeats =
    totalSpanMs > 0
      ? Math.max(1, Math.floor(totalSpanMs / (heartbeatIntervalSec * 1000)))
      : 0;
  const timeSplitMs = computeTimeSplit(records);

  const windowReasons: string[] = [];
  if (totalSpanMs < SIX_HOURS_MS) {
    windowReasons.push(
      `span ${(totalSpanMs / 3_600_000).toFixed(2)}h is under 6h`
    );
  }
  if (maxGapMs > FIFTEEN_MIN_MS) {
    windowReasons.push(
      `max gap ${(maxGapMs / 60_000).toFixed(1)}m exceeds 15m`
    );
  }

  return {
    runId,
    sourceLogPath,
    startedAt,
    endedAt,
    totalSpanMs,
    status,
    ...(stopReason !== undefined ? { stopReason } : {}),
    counts: {
      prsOpened,
      gatesPassed,
      gatesFailed,
      rejected,
      rejectedByReview,
      skippedNeedsPermission,
      failed,
      skipped: Math.max(skippedCount, skippedIssues.length),
      needsYou: needsYou.length,
      retries,
      tirionCalls,
      resumes,
      staleLockTakeovers,
      interruptions,
      halts
    },
    jobs: jobList,
    skippedIssues,
    needsYou,
    crashTimeline,
    nightTimeline,
    whatWentWrong,
    gaps: gaps.slice(0, 5),
    maxGapMs,
    heartbeats: {
      seen: heartbeatsSeen,
      expected: expectedHeartbeats,
      intervalSec: heartbeatIntervalSec
    },
    timeSplitMs,
    ...(sawTokens ? { tirionTokensTotal: tirionTokens } : {}),
    meetsSixHourWindow: windowReasons.length === 0,
    windowReasons
  };
}

/**
 * Load deterministic `RunFacts` from a JSONL run log and optional job ledger.
 */
export function loadRunFacts(options: LoadRunFactsOptions): RunFacts {
  const runId = options.runId ?? findLatestRunId(options.runsDir);
  if (!runId) {
    throw new Error(`No JSONL run logs found in ${options.runsDir}`);
  }
  const sourceLogPath = join(options.runsDir, `${runId}.jsonl`);
  if (!existsSync(sourceLogPath)) {
    throw new Error(`Run log not found: ${sourceLogPath}`);
  }
  const records = parseJsonlRecords(readFileSync(sourceLogPath, "utf8"));
  const ledger = loadLedgerJobs(options.stateDir);
  return buildRunFactsFromRecords(
    runId,
    sourceLogPath,
    records,
    ledger,
    options.heartbeatIntervalSec ?? 300
  );
}

export function formatDuration(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${String(h)}h ${String(m)}m`;
  }
  if (m > 0) {
    return `${String(m)}m ${String(s)}s`;
  }
  return `${String(s)}s`;
}

/**
 * Format a deterministic plain-text summary for `npm run run:summary`.
 */
export function formatRunSummaryText(facts: RunFacts): string {
  const lines: string[] = [
    `Run: ${facts.runId} (${facts.status})`,
    `Span: ${formatDuration(facts.totalSpanMs)} (${facts.startedAt} -> ${facts.endedAt})`,
    `Heartbeats: ${String(facts.heartbeats.seen)} seen / ${String(facts.heartbeats.expected)} expected (every ${String(facts.heartbeats.intervalSec)}s)`,
    `Time split: working ${formatDuration(facts.timeSplitMs.working)} | idle ${formatDuration(facts.timeSplitMs.idle)} | cooldown ${formatDuration(facts.timeSplitMs.cooldown)}`,
    `Jobs: ${String(facts.counts.prsOpened)} PR(s), ${String(facts.counts.gatesPassed)} gate OK, ${String(facts.counts.gatesFailed)} gate failed, ${String(facts.counts.rejected)} rejected, ${String(facts.counts.failed)} failed`,
    `Resumes: ${String(facts.counts.resumes)} | Retries: ${String(facts.counts.retries)} | Tirion calls: ${String(facts.counts.tirionCalls)}`
  ];

  if (facts.gaps.length > 0) {
    const gapList = facts.gaps
      .slice(0, 3)
      .map(
        (g) =>
          `${formatDuration(g.durationMs)}${g.exceeds15Min ? " [>15m]" : ""} (${g.from} -> ${g.to})`
      )
      .join(", ");
    lines.push(`Longest gaps: ${gapList}`);
  } else {
    lines.push("Longest gaps: none");
  }

  const verdict = facts.meetsSixHourWindow
    ? "meets the 6h unattended window: yes"
    : `meets the 6h unattended window: no (${facts.windowReasons.join("; ")})`;
  lines.push(verdict);
  return lines.join("\n");
}

