import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluatePlugTestLogs,
  formatPlugTestEvidenceBlock,
  parsePlugTestArgs,
  runPlugTest
} from "../src/plug-test.js";

const STUB_RUNNER = resolve("tests/fixtures/plug-runner-stub.mjs");

describe("plug-test crash & resume harness", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-plug-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses plug-test CLI flags and rejects invalid values", () => {
    expect(parsePlugTestArgs([])).toEqual({
      killAt: "verified",
      killWhen: "started",
      timeoutMin: 5,
      stub: false
    });
    expect(
      parsePlugTestArgs([
        "--",
        "--kill-at",
        "fixed",
        "--kill-when",
        "completed",
        "--timeout-min",
        "2",
        "--stub"
      ])
    ).toEqual({
      killAt: "fixed",
      killWhen: "completed",
      timeoutMin: 2,
      stub: true
    });

    expect(() => parsePlugTestArgs(["--kill-at", "invalid"])).toThrow();
    expect(() => parsePlugTestArgs(["--kill-when", "never"])).toThrow();
    expect(() => parsePlugTestArgs(["--timeout-min", "0"])).toThrow();
    expect(() => parsePlugTestArgs(["--unknown"])).toThrow();
  });

  it("detects duplicate completions and repeated pre-kill steps accurately", () => {
    const failing = evaluatePlugTestLogs(
      [
        { timestamp: "t1", event: "job.step", jobId: "j1", step: "discovered", status: "completed" },
        { timestamp: "t2", event: "run.resumed", issueKey: "SQ-1", lastCompletedStep: "discovered", stepProgress: "step 1/6" },
        { timestamp: "t3", event: "job.step", jobId: "j1", step: "discovered", status: "started" },
        { timestamp: "t4", event: "job.step", jobId: "j1", step: "discovered", status: "completed" }
      ],
      { killAt: "verified", killWhen: "started" }
    );
    expect(failing.passed).toBe(false);
    expect(failing.duplicateCompletions).toContain("j1:discovered (x2)");
    expect(failing.repeatedPreKillSteps).toContain("j1:discovered");
    expect(formatPlugTestEvidenceBlock(failing)).toContain("FAIL");
  });

  it("kills child runner stub with SIGKILL at verified:started, restarts, and proves PASS", async () => {
    const root = makeRoot();
    const runsDir = join(root, "runs");
    const stateDir = join(root, "state");

    const result = await runPlugTest({
      args: { killAt: "verified", killWhen: "started", timeoutMin: 1, stub: true },
      runsDir,
      commandArgs: [STUB_RUNNER, "--max-jobs", "1"],
      pollIntervalMs: 25,
      env: {
        ...process.env,
        NIGHT_CREW_RUNS_DIR: runsDir,
        NIGHT_CREW_STATE_DIR: stateDir
      }
    });

    expect(result.passed).toBe(true);
    expect(result.duplicateCompletions).toEqual([]);
    expect(result.repeatedPreKillSteps).toEqual([]);
    expect(result.preKillCompletedSteps).toEqual([
      "job-stub-1:discovered",
      "job-stub-1:planned",
      "job-stub-1:fixed"
    ]);
    expect(result.resumedLine).toContain("step 3/6");

    const block = formatPlugTestEvidenceBlock(result);
    expect(block).toContain("PULL-THE-PLUG TEST EVIDENCE: PASS");
    expect(block).toContain("Duplicate (jobId, step) completions: 0");

    // Missing events + timeout path
    const emptyEval = evaluatePlugTestLogs(
      [{ timestamp: "t0", event: "run.resumed" }],
      { killAt: "verified", killWhen: "started" }
    );
    expect(emptyEval.passed).toBe(false);
    expect(emptyEval.reasons.some((r) => r.includes("job.completed"))).toBe(true);

    const timedOut = await runPlugTest({
      args: { killAt: "verified", killWhen: "started", timeoutMin: 0.002, stub: true },
      runsDir: join(root, "empty-runs"),
      commandArgs: ["-e", "setInterval(() => {}, 1000)"],
      pollIntervalMs: 10
    });
    expect(timedOut.passed).toBe(false);
    expect(timedOut.reasons[0]).toContain("Timed out");
  });
});

