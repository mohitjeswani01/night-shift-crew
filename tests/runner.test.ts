import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FixerAgent } from "../src/agents/fixer.js";
import type { PlannerAgent } from "../src/agents/planner.js";
import type { ScoutAgent, SonarIssueCandidate } from "../src/agents/scout.js";
import type { VerifierAgent } from "../src/agents/verifier.js";
import { trimTrailingSlashes } from "../src/runner.js";
import { LockHeldError, acquireRunnerLock } from "../src/lock.js";
import {
  HttpApiError,
  JOB_STEPS,
  JsonlStepLogger,
  applyRunnerOverrides,
  classifyFatalError,
  createCrewWorkflowRunner,
  fetchOpenNightshiftPrs,
  loadConfig,
  parseRunnerArgs,
  resolvePlannerModelSpec,
  runNightCrew,
  type CrewConfig,
  type CrewLogEvent,
  type CrewStepHandlers
} from "../src/index.js";

function makeIssue(key: string): SonarIssueCandidate {
  return {
    issueKey: key,
    rule: "typescript:S1481",
    type: "CODE_SMELL",
    severity: "MINOR",
    component: `acme_widget:src/${key}.ts`,
    filePath: `src/${key}.ts`,
    line: 4,
    effort: "5min",
    message: `Fix ${key}`,
    multiFileFlow: false
  };
}

function makeConfig(root: string, overrides: Partial<CrewConfig> = {}): CrewConfig {
  const base = loadConfig({
    TARGET_REPO: "acme/widget",
    TARGET_REPO_DIR: join(root, "target"),
    TARGET_BASE_BRANCH: "main",
    SONAR_ORG: "acme",
    SONAR_TARGET_PROJECT_KEY: "acme_widget",
    SONAR_TOKEN: "super-secret-sonar-token",
    GITHUB_TOKEN: "super-secret-github-token",
    NIGHT_CREW_STATE_DIR: join(root, "state"),
    NIGHT_CREW_WORKSPACES_DIR: join(root, "workspaces"),
    NIGHT_CREW_RUNS_DIR: join(root, "runs"),
    MAX_JOBS_PER_RUN: "3",
    COOLDOWN_SEC: "0",
    IDLE_POLL_SEC: "1",
    RUN_DURATION_HOURS: "1"
  });
  return { ...base, ...overrides };
}

function readEvents(logPath: string): CrewLogEvent[] {
  return readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .map((line) => JSON.parse(line) as CrewLogEvent)
    .filter((entry) => typeof entry.event === "string");
}

describe("night crew unattended runner", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-runner-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses CLI override flags and applies them to config", () => {
    const args = parseRunnerArgs([
      "--",
      "--max-jobs",
      "5",
      "--duration-hours",
      "6.5",
      "--cooldown-sec",
      "30"
    ]);
    expect(args).toEqual({ maxJobs: 5, durationHours: 6.5, cooldownSec: 30 });

    const root = makeRoot();
    const baseCfg = makeConfig(root);
    expect(applyRunnerOverrides(baseCfg, {})).toEqual(baseCfg);
    const updated = applyRunnerOverrides(baseCfg, args);
    expect(updated.maxJobsPerRun).toBe(5);
    expect(updated.runDurationHours).toBe(6.5);
    expect(updated.cooldownSec).toBe(30);

    expect(() => parseRunnerArgs(["--max-jobs", "0"])).toThrow();
    expect(() => parseRunnerArgs(["--max-jobs", "1.5"])).toThrow();
    expect(() => parseRunnerArgs(["--cooldown-sec", "-1"])).toThrow();
    expect(() => parseRunnerArgs(["--unknown"])).toThrow();
  });

  it("refuses to start when preflight fails or lock is held by a live pid", async () => {
    const root = makeRoot();
    const config = makeConfig(root);

    await expect(
      runNightCrew({
        config,
        registerSignals: false,
        preflightFn: () =>
          Promise.resolve({
            passed: false,
            checks: [{ name: "git", status: "FAIL", detail: "git missing", fixHint: "install git" }]
          })
      })
    ).rejects.toThrow("Preflight failed");

    acquireRunnerLock({
      stateDir: config.stateDir,
      runId: "live-run",
      pid: process.pid
    });

    await expect(
      runNightCrew({
        config,
        registerSignals: false,
        preflightFn: () => Promise.resolve({ passed: true, checks: [] })
      })
    ).rejects.toThrow(LockHeldError);
  });

  it("resumes incomplete runs before scouting, takes over stale lock, and redacts secrets", async () => {
    const root = makeRoot();
    const config = makeConfig(root, { maxJobsPerRun: 1 });
    const preLogger = new JsonlStepLogger({
      runsDir: config.runsDir,
      fileName: "pre.jsonl"
    });

    // Seed an incomplete crashed job stopped after "planned" (step 2/6).
    const issue = makeIssue("SQ-RES-1");
    const preRunner = createCrewWorkflowRunner({
      stateDir: config.stateDir,
      logger: preLogger,
      handlers: {
        discovered: () => ({ step: "discovered", issue: issue as never }),
        planned: () => ({ step: "planned", reason: "safe" }),
        fixed: () => {
          throw new Error("simulated crash before fixed");
        },
        verified: () => ({ step: "verified" }),
        pr_opened: () => ({ step: "pr_opened" }),
        reported: () => ({ step: "reported" })
      }
    });
    await preRunner.runOrResumeJob({
      jobId: "job-res-1",
      issueKey: "SQ-RES-1",
      branchName: "nightshift/fix-SQ-RES-1",
      initialInput: { issue: issue as never, planReason: "safe" }
    });

    // Leave a dead-PID lock file on disk.
    writeFileSync(
      join(config.stateDir, "runner.lock.json"),
      JSON.stringify({
        pid: 999_999,
        hostname: "old-host",
        startedAt: "2026-12-20T00:00:00.000Z",
        refreshedAt: "2026-12-20T00:00:00.000Z",
        runId: "crashed-run"
      }),
      "utf8"
    );

    const callOrder: string[] = [];
    const summary = await runNightCrew({
      config,
      runId: "run-resume-check",
      crewGitSha: "abc1234",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout: {
        role: "scout",
        discover: () => {
          callOrder.push("scout");
          return Promise.resolve({ totalFetched: 0, skippedInLedger: 0, issues: [], scannedAt: new Date().toISOString() });
        },
        fetchIssueByKey: () => Promise.resolve(issue),
        fetchRuleDescription: () => Promise.resolve("desc")
      },
      planner: {
        role: "planner",
        planBatch: () => Promise.resolve({ approved: [], skipped: [], needsYou: [] })
      },
      fixer: {
        role: "fixer",
        applyFix: (inp) => {
          callOrder.push(`fix:${inp.issueKey}`);
          return Promise.resolve({
            status: "fixed",
            issueKey: inp.issueKey,
            branchName: "nightshift/fix-SQ-RES-1",
            worktreePath: join(root, "wt"),
            changedFiles: [inp.filePath],
            diffLines: 2,
            summary: "ok"
          });
        }
      },
      readDiffFn: () => Promise.resolve("+const x = 1;\n"),
      reviewer: {
        role: "reviewer",
        review: () =>
          Promise.resolve({
            verdict: "approve",
            scopeOk: true,
            behaviorRisk: "low",
            reasons: ["ok"],
            source: "llm",
            reviewedAt: new Date().toISOString()
          })
      },
      verifier: {
        role: "verifier",
        verify: (inp) => {
          callOrder.push(`verify:${inp.issue.issueKey}`);
          return Promise.resolve({
            status: "passed",
            issueKey: inp.issue.issueKey,
            branchName: inp.fix.branchName,
            prNumber: 12,
            prUrl: "https://github.com/acme/widget/pull/12",
            gateStatus: "OK",
            conditions: [],
            retried: false
          });
        }
      }
    });

    expect(summary.resumedJobs).toBe(1);
    expect(summary.counts.completed).toBe(1);
    expect(summary.stopReason).toBe("max_jobs_per_run_reached");
    expect(callOrder).toEqual(["fix:SQ-RES-1", "verify:SQ-RES-1"]);
    expect(existsSync(join(config.stateDir, "runner.lock.json"))).toBe(false);

    const rawLog = readFileSync(summary.logFilePath, "utf8");
    expect(rawLog).not.toContain("super-secret-sonar-token");
    expect(rawLog).not.toContain("super-secret-github-token");

    const events = readEvents(summary.logFilePath);
    expect(events.some((e) => e.event === "run.lock.stale_taken_over")).toBe(true);
    const resumedEv = events.find((e) => e.event === "run.resumed");
    expect(resumedEv).toMatchObject({
      jobId: "job-res-1",
      issueKey: "SQ-RES-1",
      lastCompletedStep: "planned",
      stepProgress: "step 2/6",
      skippedSteps: ["discovered", "planned"]
    });
  });

  it("halts on 4 consecutive failures and immediately on fatal auth/model errors", async () => {
    const root = makeRoot();
    const issues = ["F-1", "F-2", "F-3", "F-4", "F-5"].map(makeIssue);
    const config = makeConfig(root, { maxJobsPerRun: 10, maxConsecutiveFailures: 4 });

    const scout: ScoutAgent = {
      role: "scout",
      discover: () => Promise.resolve({ totalFetched: 5, skippedInLedger: 0, issues, scannedAt: new Date().toISOString() }),
      fetchIssueByKey: (k) => Promise.resolve(makeIssue(k)),
      fetchRuleDescription: () => Promise.resolve("desc")
    };
    const planner: PlannerAgent = {
      role: "planner",
      planBatch: ({ issues: batch }) =>
        Promise.resolve({
          approved: batch.map((issue) => ({
            issue,
            reason: "ok",
            riskScore: 1,
            estimatedEffortMin: 5
          })),
          skipped: [],
          needsYou: []
        })
    };
    const failingFixer: FixerAgent = {
      role: "fixer",
      applyFix: (inp) =>
        Promise.resolve({
          status: "failed",
          issueKey: inp.issueKey,
          branchName: `nightshift/fix-${inp.issueKey}`,
          worktreePath: join(root, "wt"),
          changedFiles: [],
          diffLines: 0,
          summary: "tests_failed",
          reason: "tests_failed"
        })
    };
    const noopVerifier: VerifierAgent = {
      role: "verifier",
      verify: () => {
        throw new Error("should not verify failed fix");
      }
    };

    const halted4 = await runNightCrew({
      config,
      runId: "run-4-fail",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer: failingFixer,
      verifier: noopVerifier
    });

    expect(halted4.status).toBe("halted");
    expect(halted4.stopReason).toContain("consecutive_failures_reached");
    expect(halted4.counts.failed).toBe(4);

    // Fatal model deprecated halts on job 1 without retrying 4 times
    const root2 = makeRoot();
    const haltedModel = await runNightCrew({
      config: makeConfig(root2, { maxJobsPerRun: 5 }),
      runId: "run-fatal-model",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer: {
        role: "fixer",
        applyFix: (inp) =>
          Promise.resolve({
            status: "failed",
            issueKey: inp.issueKey,
            branchName: `nightshift/fix-${inp.issueKey}`,
            worktreePath: join(root2, "wt"),
            changedFiles: [],
            diffLines: 0,
            summary: "deprecated",
            reason: "model_deprecated"
          })
      },
      verifier: noopVerifier
    });

    expect(haltedModel.status).toBe("halted");
    expect(haltedModel.stopReason).toContain("model_unavailable");
    expect(haltedModel.jobsAttempted).toBe(1);

    expect(classifyFatalError(new HttpApiError(401, "u", "nope"))).toContain("auth_error");
    expect(classifyFatalError(new HttpApiError(429, "u", "limit"))).toContain("quota_exceeded");
  });

  it("enforces MAX_OPEN_NIGHTSHIFT_PRS, MAX_TIRION_CALLS_PER_RUN, idle polling, and SIGINT", async () => {
    const root = makeRoot();
    let nowMs = 1_700_000_000_000;
    const config = makeConfig(root, {
      maxOpenNightshiftPrs: 10,
      runDurationHours: 1,
      idlePollSec: 1800
    });

    const stoppedAtCap = await runNightCrew({
      config,
      runId: "run-pr-cap",
      clock: () => nowMs,
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 10, issueKeys: new Set() })
    });
    expect(stoppedAtCap.stopReason).toBe("max_open_nightshift_prs_reached");

    // Idle polling advances clock past duration deadline and exits cleanly
    const rootIdle = makeRoot();
    nowMs = 1_700_000_000_000;
    const idleSummary = await runNightCrew({
      config: makeConfig(rootIdle, {
        runDurationHours: 1,
        idlePollSec: 2000
      }),
      runId: "run-idle",
      clock: () => nowMs,
      sleep: (ms) => {
        nowMs += ms;
        return Promise.resolve();
      },
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout: {
        role: "scout",
        discover: () => Promise.resolve({ totalFetched: 0, skippedInLedger: 0, issues: [], scannedAt: new Date().toISOString() }),
        fetchIssueByKey: () => Promise.resolve(makeIssue("NONE")),
        fetchRuleDescription: () => Promise.resolve(undefined)
      },
      planner: {
        role: "planner",
        planBatch: () => Promise.resolve({ approved: [], skipped: [], needsYou: [] })
      }
    });
    expect(idleSummary.status).toBe("finished");
    expect(idleSummary.stopReason).toBe("run_duration_elapsed");

    // Test fetchOpenNightshiftPrs parsing across pages
    const prsSummary = await fetchOpenNightshiftPrs(
      "acme/widget",
      "tok",
      () =>
        Promise.resolve(
          new Response(
            JSON.stringify([
              { number: 1, head: { ref: "nightshift/fix-SQ-1" }, labels: [{ name: "night-shift" }] },
              { number: 2, head: { ref: "feature/unrelated" }, labels: [{ name: "bug" }] },
              { number: 3, head: { ref: "other-branch" }, labels: [{ name: "night-shift" }] }
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        )
    );
    expect(prsSummary.openCount).toBe(2);
    expect([...prsSummary.issueKeys]).toEqual(["SQ-1"]);
  });

  it("handles SIGINT interruption cleanly and releases lock", async () => {
    const root = makeRoot();
    const config = makeConfig(root, { runDurationHours: 2, idlePollSec: 300, heartbeatIntervalSec: 1 });
    const hookPromise = runNightCrew({
      config,
      runId: "run-sigint",
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout: {
        role: "scout",
        discover: () => Promise.resolve({ totalFetched: 0, skippedInLedger: 0, issues: [], scannedAt: new Date().toISOString() }),
        fetchIssueByKey: () => Promise.resolve(makeIssue("NONE")),
        fetchRuleDescription: () => Promise.resolve(undefined)
      },
      planner: {
        role: "planner",
        planBatch: () => Promise.resolve({ approved: [], skipped: [], needsYou: [] })
      }
    });

    // Wait briefly for at least one real heartbeat and idle wait, then emit SIGINT
    await new Promise((r) => setTimeout(r, 1150));
    process.emit("SIGINT", "SIGINT");

    const summary = await hookPromise;
    expect(summary.status).toBe("interrupted");
    expect(summary.stopReason).toContain("SIGINT");
    expect(existsSync(join(config.stateDir, "runner.lock.json"))).toBe(false);
    const events = readEvents(summary.logFilePath);
    expect(events.some((e) => e.event === "run.heartbeat")).toBe(true);
    expect(events.some((e) => e.event === "run.interrupted")).toBe(true);
  });

  it("tracks completed step outputs and durationMs in CrewWorkflowRunner", async () => {
    const root = makeRoot();
    const logger = new JsonlStepLogger({ runsDir: join(root, "runs"), fileName: "steps.jsonl" });
    let now = 1000;
    const seenFixedInput: unknown[] = [];

    const handlers: CrewStepHandlers = {
      discovered: (inp) => ({ step: "discovered", ...inp }),
      planned: (inp) => ({ step: "planned", ...inp }),
      fixed: (_inp, ctx) => {
        now += 25;
        return { step: "fixed", customVal: ctx?.initialInput.tag ?? "none" };
      },
      verified: (_inp, ctx) => {
        seenFixedInput.push(ctx?.completedStepOutputs.fixed?.customVal);
        return { step: "verified" };
      },
      pr_opened: () => ({ step: "pr_opened" }),
      reported: () => ({ step: "reported" })
    };

    const wfRunner = createCrewWorkflowRunner({
      stateDir: join(root, "state"),
      logger,
      clock: () => now,
      handlers
    });

    const result = await wfRunner.runOrResumeJob({
      jobId: "job-ctx",
      issueKey: "SQ-CTX",
      branchName: "nightshift/fix-SQ-CTX",
      initialInput: { tag: "persisted-tag" }
    });

    expect(result.state.completedSteps).toEqual([...JOB_STEPS]);
    expect(seenFixedInput).toEqual(["persisted-tag"]);
    expect(await wfRunner.listIncompleteRuns()).toEqual([]);
  });

  it("handles rejected fixes, tirion call cap, cooldowns, heartbeats, pagination, and onRunComplete hook", async () => {
    const root = makeRoot();
    let nowMs = 1_700_000_000_000;
    const config = makeConfig(root, {
      maxJobsPerRun: 5,
      maxTirionCallsPerRun: 1,
      cooldownSec: 1,
      heartbeatIntervalSec: 1,
      idlePollSec: 2
    });

    const rejectedSummaryHook: unknown[] = [];
    const issue1 = makeIssue("REJ-1");

    const summary = await runNightCrew({
      config,
      runId: "run-cap-heartbeat",
      clock: () => nowMs,
      sleep: async (ms) => {
        nowMs += ms;
        await new Promise((r) => setTimeout(r, 10));
      },
      registerSignals: false,
      runCommand: () => Promise.resolve({ stdout: "", stderr: "no git", exitCode: 1 }),
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout: {
        role: "scout",
        discover: () =>
          Promise.resolve({
            totalFetched: 1,
            skippedInLedger: 0,
            issues: [issue1],
            scannedAt: new Date().toISOString()
          }),
        fetchIssueByKey: () => Promise.resolve(issue1),
        fetchRuleDescription: () => Promise.resolve(undefined)
      },
      planner: {
        role: "planner",
        planBatch: () =>
          Promise.resolve({
            approved: [{ issue: issue1, reason: "ok", riskScore: 2, estimatedEffortMin: 10 }],
            skipped: [
              {
                issue: makeIssue("SKIP-1"),
                reason: "too risky"
              }
            ],
            needsYou: [
              {
                issue: makeIssue("SEC-1"),
                reason: "security_vulnerability"
              }
            ]
          })
      },
      fixer: {
        role: "fixer",
        applyFix: (inp) =>
          Promise.resolve({
            status: "rejected",
            issueKey: inp.issueKey,
            branchName: `nightshift/fix-${inp.issueKey}`,
            worktreePath: join(root, "wt"),
            changedFiles: ["a.ts", "b.ts", "c.ts"],
            diffLines: 200,
            summary: "max_files_exceeded",
            reason: "max_files_exceeded"
          })
      },
      verifier: {
        role: "verifier",
        verify: () => {
          throw new Error("should not verify rejected fix");
        }
      },
      onRunComplete: (out) => {
        rejectedSummaryHook.push(out);
      }
    });

    expect(summary.counts.rejected).toBe(1);
    expect(summary.tirionCalls).toBe(1);
    expect(summary.stopReason).toBe("max_tirion_calls_reached");
    expect(rejectedSummaryHook).toHaveLength(1);

    // Verify paginated PR listing and fatal reason classification branches
    let pageCalls = 0;
    const paginatedPrs = await fetchOpenNightshiftPrs("acme/widget", "tok", () => {
      pageCalls += 1;
      if (pageCalls === 1) {
        return Promise.resolve(
          new Response(
            JSON.stringify(
              Array.from({ length: 100 }, (_, idx) => ({
                number: idx + 1,
                head: { ref: idx === 0 ? "nightshift/fix-P-1" : "feat/other" }
              }))
            ),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify([{ number: 101, head: { ref: "nightshift/fix-P-2" } }]),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    });
    expect(paginatedPrs.openCount).toBe(2);
    expect([...paginatedPrs.issueKeys]).toEqual(["P-1", "P-2"]);

    expect(classifyFatalError(new Error("Unauthorized token"))).toContain("auth_error");
    expect(classifyFatalError(new Error("insufficient_quota"))).toContain("quota_exceeded");
    expect(classifyFatalError(new HttpApiError(403, "u", "forbidden"))).toContain("auth_error");
    expect(classifyFatalError(new HttpApiError(500, "u", "server error"))).toBeUndefined();
    expect(classifyFatalError("model_deprecated")).toContain("model_unavailable");
    expect(classifyFatalError(new Error("ordinary transient hiccup"))).toBeUndefined();

    expect(() => parseRunnerArgs(["--duration-hours", "0"])).toThrow();
    expect(() => parseRunnerArgs(["--duration-hours", "abc"])).toThrow();
    expect(() => parseRunnerArgs(["--cooldown-sec", "1.5"])).toThrow();
    expect(() => parseRunnerArgs(["--max-jobs"])).toThrow();

    expect(resolvePlannerModelSpec({}, "custom:model-x")).toBe("custom:model-x");
    expect(resolvePlannerModelSpec({ OMEGA_MODEL: "groq:llama" })).toBe("groq:llama");
    expect(resolvePlannerModelSpec({ GEMINI_API_KEY: "g-key" })).toBe("google:gemini-2.5-flash");
    expect(resolvePlannerModelSpec({ ANTHROPIC_API_KEY: "a-key" })).toBe("anthropic:claude-sonnet-4-5");
    expect(resolvePlannerModelSpec({})).toBe("openai:gpt-4o-mini");

    // Verify cooldown execution between jobs when cap is not yet reached
    const rootCool = makeRoot();
    let coolClock = 1_700_000_000_000;
    const coolSleeps: number[] = [];
    const issueCool = makeIssue("COOL-1");
    const coolSummary = await runNightCrew({
      config: makeConfig(rootCool, {
        maxJobsPerRun: 2,
        cooldownSec: 15,
        idlePollSec: 3600,
        runDurationHours: 1
      }),
      runId: "run-cooldown",
      clock: () => coolClock,
      runCommand: () => Promise.reject(new Error("git missing")),
      sleep: (ms) => {
        coolSleeps.push(ms);
        coolClock += ms;
        return Promise.resolve();
      },
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout: {
        role: "scout",
        discover: () =>
          Promise.resolve({
            totalFetched: 1,
            skippedInLedger: 0,
            issues: [issueCool],
            scannedAt: new Date().toISOString()
          }),
        fetchIssueByKey: () => Promise.resolve(issueCool),
        fetchRuleDescription: () => Promise.resolve("desc")
      },
      planner: {
        role: "planner",
        planBatch: () =>
          Promise.resolve({
            approved: [{ issue: issueCool, reason: "ok", riskScore: 1, estimatedEffortMin: 5 }],
            skipped: [],
            needsYou: []
          })
      },
      fixer: {
        role: "fixer",
        applyFix: (inp) =>
          Promise.resolve({
            status: "fixed",
            issueKey: inp.issueKey,
            branchName: `nightshift/fix-${inp.issueKey}`,
            worktreePath: join(rootCool, "wt"),
            changedFiles: [inp.filePath],
            diffLines: 2,
            summary: "ok"
          })
      },
      readDiffFn: () => Promise.resolve("+const x = 1;\n"),
      reviewer: {
        role: "reviewer",
        review: () =>
          Promise.resolve({
            verdict: "approve",
            scopeOk: true,
            behaviorRisk: "low",
            reasons: ["ok"],
            source: "llm",
            reviewedAt: new Date().toISOString()
          })
      },
      verifier: {
        role: "verifier",
        verify: (inp) =>
          Promise.resolve({
            status: "passed",
            issueKey: inp.issue.issueKey,
            branchName: inp.fix.branchName,
            prNumber: 9,
            prUrl: "https://github.com/acme/widget/pull/9",
            gateStatus: "OK",
            conditions: [],
            retried: false
          })
      }
    });
    expect(coolSummary.counts.completed).toBe(1);
    expect(coolSleeps).toContain(15_000);

    // Verify default scout/fixer/verifier agent wiring works cleanly via DI fetchFn/runCommand
    const rootWire = makeRoot();
    let wireNow = 1_700_000_000_000;
    const wireSummary = await runNightCrew({
      config: makeConfig(rootWire, {
        maxJobsPerRun: 1,
        runDurationHours: 1,
        idlePollSec: 3600
      }),
      runId: "run-wire",
      clock: () => wireNow,
      registerSignals: false,
      runCommand: () => Promise.resolve({ stdout: "deadbeef\n", stderr: "", exitCode: 0 }),
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchFn: (url) => {
        const target =
          typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (target.includes("/pulls")) {
          return Promise.resolve(
            new Response(JSON.stringify([]), {
              status: 200,
              headers: { "Content-Type": "application/json" }
            })
          );
        }
        if (target.includes("/api/issues/search")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                paging: { pageIndex: 1, pageSize: 100, total: 0 },
                issues: []
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            )
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({}), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          })
        );
      },
      sleep: (ms) => {
        wireNow += ms;
        return Promise.resolve();
      },
      planner: {
        role: "planner",
        planBatch: () => Promise.resolve({ approved: [], skipped: [], needsYou: [] })
      }
    });
    expect(wireSummary.stopReason).toBe("run_duration_elapsed");

    expect(trimTrailingSlashes("https://api.github.com///")).toBe("https://api.github.com");
    expect(trimTrailingSlashes(`https://api.github.com${"/".repeat(50_000)}`)).toBe(
      "https://api.github.com"
    );

    // Log planner.failed cleanly and halt on fatal/consecutive planner errors instead of hanging silently
    const rootPlanErr = makeRoot();
    const planErrIssue = makeIssue("SQ-PLAN-ERR");
    const planErrSummary = await runNightCrew({
      config: makeConfig(rootPlanErr, { maxConsecutiveFailures: 2 }),
      runId: "run-planner-failed",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout: {
        role: "scout",
        discover: () =>
          Promise.resolve({
            totalFetched: 1,
            skippedInLedger: 0,
            issues: [planErrIssue],
            scannedAt: new Date().toISOString()
          }),
        fetchIssueByKey: () => Promise.resolve(planErrIssue),
        fetchRuleDescription: () => Promise.resolve("desc")
      },
      planner: {
        role: "planner",
        planBatch: () =>
          Promise.reject(new Error("planner_timeout: LLM returned content: null"))
      }
    });
    expect(planErrSummary.status).toBe("halted");
    const planErrEvents = readEvents(planErrSummary.logFilePath);
    expect(planErrEvents.some((e) => e.event === "planner.failed")).toBe(true);

    // Circuit breaker: skipped_needs_permission and rejected_by_review must NOT trigger MAX_CONSECUTIVE_FAILURES
    const rootCb = makeRoot();
    const cbIssues = ["CB-1", "CB-2", "CB-3"].map(makeIssue);
    const cbSummary = await runNightCrew({
      config: makeConfig(rootCb, {
        maxJobsPerRun: 3,
        maxConsecutiveFailures: 2
      }),
      runId: "run-cb-skip-review",
      registerSignals: false,
      runCommand: () => Promise.resolve({ stdout: "", stderr: "", exitCode: 0 }),
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout: {
        role: "scout",
        discover: () =>
          Promise.resolve({
            totalFetched: 3,
            skippedInLedger: 0,
            issues: cbIssues,
            scannedAt: new Date().toISOString()
          }),
        fetchIssueByKey: (k) => Promise.resolve(makeIssue(k)),
        fetchRuleDescription: () => Promise.resolve("desc")
      },
      planner: {
        role: "planner",
        planBatch: ({ issues: batch }) =>
          Promise.resolve({
            approved: batch.map((issue) => ({
              issue,
              reason: "ok",
              riskScore: 1,
              estimatedEffortMin: 5
            })),
            skipped: [],
            needsYou: []
          })
      },
      fixer: {
        role: "fixer",
        applyFix: (inp) => {
          if (inp.issueKey === "CB-1" || inp.issueKey === "CB-2") {
            return Promise.resolve({
              status: "rejected",
              issueKey: inp.issueKey,
              branchName: `nightshift/fix-${inp.issueKey}`,
              worktreePath: join(rootCb, "wt"),
              changedFiles: [],
              diffLines: 0,
              summary: "permission prompt",
              reason: "skipped_needs_permission: npm install"
            });
          }
          return Promise.resolve({
            status: "fixed",
            issueKey: inp.issueKey,
            branchName: `nightshift/fix-${inp.issueKey}`,
            worktreePath: join(rootCb, "wt"),
            changedFiles: [inp.filePath],
            diffLines: 1,
            summary: "ok"
          });
        }
      },
      readDiffFn: () => Promise.resolve("+const x = 1;\n"),
      reviewer: {
        role: "reviewer",
        review: () =>
          Promise.resolve({
            verdict: "reject",
            scopeOk: false,
            behaviorRisk: "high",
            reasons: ["out of scope"],
            source: "llm",
            reviewedAt: new Date().toISOString()
          })
      },
      verifier: {
        role: "verifier",
        verify: () => {
          throw new Error("should not verify rejected jobs");
        }
      }
    });

    expect(cbSummary.status).toBe("finished");
    expect(cbSummary.counts.skippedNeedsPermission).toBe(2);
    expect(cbSummary.counts.rejectedByReview).toBe(1);
    expect(cbSummary.counts.failed).toBe(0);
    const cbEvents = readEvents(cbSummary.logFilePath);
    expect(cbEvents.some((e) => e.event === "job.skipped_needs_permission")).toBe(true);
    const finishedEv = cbEvents.find((e) => e.event === "run.finished");
    expect(finishedEv?.counts).toMatchObject({
      skippedNeedsPermission: 2,
      rejectedByReview: 1,
      failed: 0
    });
  });
});
