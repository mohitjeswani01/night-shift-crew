import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findLatestRunId,
  formatDuration,
  formatRunSummaryText,
  loadRunFacts
} from "../src/run-facts.js";
import { parseRunSummaryArgs, runSummaryCli } from "../src/run-summary.js";

/**
 * FIXTURE DATA ONLY — real reports must only be generated from real run logs.
 */
function writeFixtureRunLog(runsDir: string, runId: string, lines: readonly unknown[]): void {
  writeFileSync(
    join(runsDir, `${runId}.jsonl`),
    `${lines.map((l) => JSON.stringify(l)).join("\n")}\n{partial-crash-line`,
    "utf8"
  );
}

describe("RunFacts and run:summary (using fixture logs)", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-facts-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds deterministic RunFacts and flags 6h window verdict accurately", () => {
    const root = makeRoot();
    const runsDir = join(root, "runs");
    const stateDir = join(root, "state");
    mkdirSync(runsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    writeFileSync(
      join(stateDir, "jobs.json"),
      JSON.stringify({
        version: 1,
        jobs: [
          {
            jobId: "j1",
            issueKey: "SQ-1",
            branchName: "nightshift/fix-SQ-1",
            threadId: "job-j1",
            retryCount: 1,
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:05:00.000Z"
          }
        ]
      }),
      "utf8"
    );

    writeFixtureRunLog(runsDir, "fixture-run-6h", [
      {
        timestamp: "2026-12-20T00:00:00.000Z",
        event: "run.started",
        runId: "fixture-run-6h",
        config: { heartbeatIntervalSec: 300 }
      },
      {
        timestamp: "2026-12-20T00:01:00.000Z",
        event: "run.lock.stale_taken_over",
        runId: "fixture-run-6h",
        previousPid: 9999
      },
      {
        timestamp: "2026-12-20T00:02:00.000Z",
        event: "run.resumed",
        runId: "fixture-run-6h",
        jobId: "j1",
        issueKey: "SQ-1",
        lastCompletedStep: "planned",
        stepProgress: "step 2/6"
      },
      {
        timestamp: "2026-12-20T00:03:00.000Z",
        event: "planner.completed",
        runId: "fixture-run-6h",
        skippedCount: 1,
        skipped: [{ issueKey: "SQ-SKIP", reason: "effort_exceeds_30min" }],
        needsYou: [{ issueKey: "SQ-SEC", type: "VULNERABILITY", reason: "security_vulnerability" }]
      },
      {
        timestamp: "2026-12-20T00:04:00.000Z",
        event: "job.step",
        jobId: "j1",
        issueKey: "SQ-1",
        step: "fixed",
        status: "started",
        metadata: { rule: "typescript:S1481", filePath: "src/a.ts", tokensTotal: 450 }
      },
      {
        timestamp: "2026-12-20T00:05:00.000Z",
        event: "job.step",
        jobId: "j1",
        issueKey: "SQ-1",
        step: "fixed",
        status: "completed",
        durationMs: 60_000,
        metadata: { prNumber: 42, prUrl: "https://github.com/acme/app/pull/42" }
      },
      {
        timestamp: "2026-12-20T00:06:00.000Z",
        event: "job.completed",
        runId: "fixture-run-6h",
        jobId: "j1",
        issueKey: "SQ-1",
        outcome: "completed",
        gateStatus: "OK",
        retried: true,
        prNumber: 42,
        prUrl: "https://github.com/acme/app/pull/42"
      },
      {
        timestamp: "2026-12-20T00:07:00.000Z",
        event: "run.heartbeat",
        runId: "fixture-run-6h",
        state: "idle",
        tirionCalls: 2
      },
      {
        timestamp: "2026-12-20T00:25:00.000Z",
        event: "run.heartbeat",
        runId: "fixture-run-6h",
        state: "cooldown",
        tirionCalls: 2
      },
      {
        timestamp: "2026-12-20T00:26:00.000Z",
        event: "error",
        runId: "fixture-run-6h",
        issueKey: "SQ-2",
        message: "transient timeout"
      },
      {
        timestamp: "2026-12-20T06:05:00.000Z",
        event: "run.finished",
        runId: "fixture-run-6h",
        stopReason: "run_duration_elapsed",
        tirionCalls: 2
      }
    ]);

    expect(findLatestRunId(runsDir)).toBe("fixture-run-6h");
    writeFixtureRunLog(runsDir, "z-fixture-newer", []);
    expect(findLatestRunId(runsDir)).toBe("z-fixture-newer");
    rmSync(join(runsDir, "z-fixture-newer.jsonl"));
    const facts = loadRunFacts({ runsDir, stateDir });
    expect(facts.counts.prsOpened).toBe(1);
    expect(facts.counts.gatesPassed).toBe(1);
    expect(facts.counts.retries).toBe(1);
    expect(facts.counts.resumes).toBe(1);
    expect(facts.counts.staleLockTakeovers).toBe(1);
    expect(facts.counts.skipped).toBe(1);
    expect(facts.counts.tirionCalls).toBe(2);
    expect(facts.tirionTokensTotal).toBe(450);
    expect(facts.needsYou.some((n) => n.category === "security")).toBe(true);
    expect(facts.needsYou.some((n) => n.category === "approval")).toBe(true);
    expect(facts.whatWentWrong.length).toBeGreaterThanOrEqual(3);
    expect(facts.meetsSixHourWindow).toBe(false);
    expect(facts.windowReasons[0]).toContain("exceeds 15m");

    const text = formatRunSummaryText(facts);
    expect(text).toContain("meets the 6h unattended window: no");
    expect(text).toContain("[>15m]");
  });

  it("handles run:summary CLI args, JSON mode, and healthy short run", () => {
    expect(parseRunSummaryArgs(["--", "--run", "r1", "--json"])).toEqual({
      runId: "r1",
      json: true
    });
    expect(() => parseRunSummaryArgs(["--run"])).toThrow();
    expect(() => parseRunSummaryArgs(["--bogus"])).toThrow();
    expect(formatDuration(3_720_000)).toBe("1h 2m");
    expect(formatDuration(125_000)).toBe("2m 5s");
    expect(formatDuration(9_000)).toBe("9s");

    const root = makeRoot();
    const runsDir = join(root, "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFixtureRunLog(runsDir, "fixture-short", [
      { timestamp: "2026-12-20T00:00:00.000Z", event: "run.started", runId: "fixture-short" },
      { timestamp: "2026-12-20T00:05:00.000Z", event: "run.finished", runId: "fixture-short", stopReason: "max_jobs_per_run_reached" }
    ]);

    const jsonOut = runSummaryCli(
      ["--run", "fixture-short", "--json"],
      { NIGHT_CREW_RUNS_DIR: runsDir, NIGHT_CREW_STATE_DIR: join(root, "state") }
    );
    const parsed = JSON.parse(jsonOut) as { meetsSixHourWindow: boolean; runId: string };
    expect(parsed.runId).toBe("fixture-short");
    expect(parsed.meetsSixHourWindow).toBe(false);

    const textOut = runSummaryCli(
      ["--run", "fixture-short"],
      { NIGHT_CREW_RUNS_DIR: runsDir, NIGHT_CREW_STATE_DIR: join(root, "state") }
    );
    expect(textOut).toContain("span");
    expect(findLatestRunId(join(root, "missing"))).toBeUndefined();
    expect(() => loadRunFacts({ runsDir: join(root, "empty") })).toThrow();
    expect(() => loadRunFacts({ runsDir, runId: "nope" })).toThrow();
  });

  it("reports yes for a valid 6h+ window with no >15m gaps and records failed/halted/interrupted runs", () => {
    const root = makeRoot();
    const runsDir = join(root, "runs");
    const stateDir = join(root, "state");
    mkdirSync(runsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "jobs.json"), "{corrupt", "utf8");

    const lines: unknown[] = [
      { timestamp: "2026-12-20T00:00:00.000Z", event: "run.started", runId: "fixture-ok-6h" }
    ];
    for (let min = 10; min <= 370; min += 10) {
      const ts = new Date(Date.UTC(2026, 11, 20, 0, min, 0)).toISOString();
      lines.push({
        timestamp: ts,
        event: "run.heartbeat",
        runId: "fixture-ok-6h",
        state: "working",
        tirionCalls: 1
      });
    }
    lines.push({
      timestamp: new Date(Date.UTC(2026, 11, 20, 6, 10, 0)).toISOString(),
      event: "run.finished",
      runId: "fixture-ok-6h",
      stopReason: "run_duration_elapsed",
      tirionCalls: 1
    });

    writeFixtureRunLog(runsDir, "fixture-ok-6h", lines);
    const okFacts = loadRunFacts({ runsDir, stateDir, runId: "fixture-ok-6h" });
    expect(okFacts.meetsSixHourWindow).toBe(true);
    expect(formatRunSummaryText(okFacts)).toContain("meets the 6h unattended window: yes");

    writeFixtureRunLog(runsDir, "fixture-fail", [
      { timestamp: "2026-12-20T00:00:00.000Z", event: "run.started", runId: "fixture-fail" },
      { timestamp: "2026-12-20T00:01:00.000Z", event: "job.step", jobId: "jf", issueKey: "SQ-F", step: "fixed", status: "failed", detail: "boom" },
      { timestamp: "2026-12-20T00:02:00.000Z", event: "job.completed", runId: "fixture-fail", jobId: "jf", issueKey: "SQ-F", outcome: "failed", gateStatus: "ERROR", reason: "gate_error" },
      { timestamp: "2026-12-20T00:03:00.000Z", event: "job.completed", runId: "fixture-fail", jobId: "jr", issueKey: "SQ-R", outcome: "rejected", gateStatus: "NONE", reason: "max_files" },
      { timestamp: "2026-12-20T00:04:00.000Z", event: "run.interrupted", runId: "fixture-fail", stopReason: "SIGINT" },
      { timestamp: "2026-12-20T00:05:00.000Z", event: "run.halted", runId: "fixture-fail", stopReason: "auth_error" }
    ]);
    const failFacts = loadRunFacts({ runsDir, runId: "fixture-fail" });
    expect(failFacts.status).toBe("halted");
    expect(failFacts.counts.failed).toBe(1);
    expect(failFacts.counts.rejected).toBe(1);
    expect(failFacts.counts.halts).toBe(1);
    expect(failFacts.counts.interruptions).toBe(1);
    expect(failFacts.needsYou.some((n) => n.category === "failed_job")).toBe(true);

    // Handle missing/out-of-order timestamps, missing jobId/issueKey, and zero gaps cleanly
    writeFixtureRunLog(runsDir, "fixture-edge", [
      { event: "run.started", runId: "fixture-edge" },
      { timestamp: "not-a-date", event: "job.step", status: "started" },
      { timestamp: "2026-12-20T00:01:00.000Z", event: "run.lock.stale_taken_over", runId: "fixture-edge" },
      { timestamp: "2026-12-20T00:02:00.000Z", event: "run.resumed", runId: "fixture-edge" },
      { timestamp: "2026-12-20T00:03:00.000Z", event: "planner.completed", runId: "fixture-edge", needsYou: [{ type: "VULNERABILITY" }], skipped: [{}] },
      { timestamp: "2026-12-20T00:04:00.000Z", event: "error", runId: "fixture-edge" },
      { timestamp: "2026-12-20T00:05:00.000Z", event: "job.completed", runId: "fixture-edge" },
      { timestamp: "2026-12-20T00:01:00.000Z", event: "run.finished", runId: "fixture-edge" }
    ]);
    const edgeFacts = loadRunFacts({ runsDir, runId: "fixture-edge" });
    expect(edgeFacts.crashTimeline.length).toBe(2);

    writeFixtureRunLog(runsDir, "fixture-one-line", [
      { timestamp: "2026-12-20T00:00:00.000Z", event: "run.started", runId: "fixture-one-line" }
    ]);
    const oneLineFacts = loadRunFacts({ runsDir, runId: "fixture-one-line" });
    expect(oneLineFacts.gaps).toHaveLength(0);
    expect(formatRunSummaryText(oneLineFacts)).toContain("Longest gaps: none");
  });
});
