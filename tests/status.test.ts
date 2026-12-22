import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatCrewStatus, readCrewStatus, runStatusCli } from "../src/status.js";

describe("read-only npm run status", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-status-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports empty state read-only without creating any files", () => {
    const root = makeRoot();
    const stateDir = join(root, "state");
    const runsDir = join(root, "runs");
    const snap = readCrewStatus({ stateDir, runsDir });
    expect(snap.lock.state).toBe("none");
    expect(snap.stopFilePresent).toBe(false);
    expect(snap.lastLogLines).toHaveLength(0);
    expect(readdirSync(root)).toHaveLength(0);

    const formatted = formatCrewStatus(snap);
    expect(formatted).toContain("Lock: none");
    expect(formatted).toContain("Current job: none");
    expect(formatted).toContain("(none)");
  });

  it("prints lock liveness, heartbeat age, job counts, current step, and last 5 lines", () => {
    const root = makeRoot();
    const stateDir = join(root, "state");
    const runsDir = join(root, "runs");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(runsDir, { recursive: true });

    writeFileSync(
      join(stateDir, "runner.lock.json"),
      JSON.stringify({
        pid: 4242,
        hostname: "host-a",
        startedAt: "2026-12-20T01:00:00.000Z",
        refreshedAt: "2026-12-20T01:05:00.000Z",
        runId: "run-s1"
      }),
      "utf8"
    );
    writeFileSync(
      join(stateDir, "jobs.json"),
      JSON.stringify({ version: 1, jobs: [{ jobId: "j1" }, { jobId: "j2" }] }),
      "utf8"
    );
    writeFileSync(join(stateDir, "STOP"), "stop", "utf8");

    const lines = [
      { timestamp: "2026-12-20T01:00:00.000Z", event: "run.started", runId: "run-s1" },
      { timestamp: "2026-12-20T01:01:00.000Z", event: "job.step", jobId: "j1", issueKey: "SQ-1", step: "discovered", status: "completed" },
      { timestamp: "2026-12-20T01:02:00.000Z", event: "job.completed", runId: "run-s1", jobId: "j1", issueKey: "SQ-1", outcome: "completed" },
      { timestamp: "2026-12-20T01:03:00.000Z", event: "job.completed", runId: "run-s1", jobId: "j2", issueKey: "SQ-2", outcome: "rejected" },
      { timestamp: "2026-12-20T01:04:00.000Z", event: "job.completed", runId: "run-s1", jobId: "j3", issueKey: "SQ-3", outcome: "failed" },
      { timestamp: "2026-12-20T01:05:00.000Z", event: "run.heartbeat", runId: "run-s1", state: "working" },
      { timestamp: "2026-12-20T01:06:00.000Z", event: "job.step", jobId: "j4", issueKey: "SQ-4", step: "verified", status: "started" }
    ];
    writeFileSync(
      join(runsDir, "run-s1.jsonl"),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n{partial`,
      "utf8"
    );

    const alive = readCrewStatus({
      stateDir,
      runsDir,
      clock: () => Date.parse("2026-12-20T01:07:00.000Z"),
      isPidAlive: () => true
    });
    expect(alive.lock.state).toBe("alive");
    expect(alive.stopFilePresent).toBe(true);
    expect(alive.lastHeartbeatAgeMs).toBe(120_000);
    expect(alive.jobsByState).toEqual({
      completed: 1,
      failed: 1,
      rejected: 1,
      totalInLedger: 2
    });
    expect(alive.currentJob).toEqual({
      jobId: "j4",
      issueKey: "SQ-4",
      step: "verified",
      status: "started"
    });
    expect(alive.lastLogLines).toHaveLength(5);

    const text = formatCrewStatus(alive);
    expect(text).toContain("pid 4242 (alive)");
    expect(text).toContain("STOP file: present");
    expect(text).toContain("2m 0s");
    expect(text).toContain("SQ-4");

    const cliOut = runStatusCli({
      NIGHT_CREW_STATE_DIR: stateDir,
      NIGHT_CREW_RUNS_DIR: runsDir
    });
    expect(cliOut).toContain("run-s1");
  });

  it("tolerates malformed lock and ledger files gracefully", () => {
    const root = makeRoot();
    const stateDir = join(root, "state");
    const runsDir = join(root, "runs");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "runner.lock.json"), "{bad", "utf8");
    writeFileSync(join(stateDir, "jobs.json"), "{bad", "utf8");

    const snap = readCrewStatus({ stateDir, runsDir });
    expect(snap.lock.state).toBe("none");
    expect(snap.jobsByState.totalInLedger).toBe(0);

    writeFileSync(join(stateDir, "runner.lock.json"), "42", "utf8");
    writeFileSync(join(stateDir, "jobs.json"), "{}", "utf8");
    expect(readCrewStatus({ stateDir, runsDir }).lock.state).toBe("none");

    writeFileSync(
      join(stateDir, "runner.lock.json"),
      JSON.stringify({
        pid: 999999,
        hostname: "h",
        startedAt: "2026-12-20T00:00:00.000Z",
        refreshedAt: "2026-12-20T00:00:00.000Z",
        runId: "r-dead"
      }),
      "utf8"
    );
    const deadSnap = readCrewStatus({ stateDir, runsDir, isPidAlive: () => false });
    expect(deadSnap.lock.state).toBe("dead");
    expect(formatCrewStatus(deadSnap)).toContain("pid 999999 (dead)");
  });
});

