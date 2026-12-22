import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { FixerIssueInput, FixerResult } from "../src/agents/fixer.js";
import type { PlannerAgent } from "../src/agents/planner.js";
import type { ScoutAgent, SonarIssueCandidate } from "../src/agents/scout.js";
import { execCommand, runGit } from "../src/exec.js";
import {
  TEST_FILE_PATTERN,
  checkAddedDependencies
} from "../src/reviewer.js";
import {
  JobStore,
  JsonlStepLogger,
  ReviewUnavailableError,
  createCrewWorkflowRunner,
  createOmegaReviewer,
  evaluateReviewHardChecks,
  loadConfig,
  loadRunFacts,
  readWorktreeDiff,
  renderHtmlReport,
  renderMarkdownReport,
  runNightCrew,
  truncateDiffForReview,
  type CrewConfig,
  type CrewLogEvent
} from "../src/index.js";

function makeIssueInput(overrides: Partial<FixerIssueInput> = {}): FixerIssueInput {
  return {
    jobId: "job-rev-1",
    issueKey: "SQ-REV-1",
    rule: "typescript:S1481",
    message: "Remove unused variable",
    filePath: "src/app.ts",
    line: 2,
    ruleDescription: "Unused variables should be removed.",
    ...overrides
  };
}

function makeFixResult(overrides: Partial<FixerResult> = {}): FixerResult {
  return {
    status: "fixed",
    issueKey: "SQ-REV-1",
    branchName: "nightshift/fix-SQ-REV-1",
    worktreePath: "/tmp/wt",
    changedFiles: ["src/app.ts"],
    diffLines: 2,
    summary: "Removed unused variable",
    ...overrides
  };
}

function makeScoutIssue(issueKey: string): SonarIssueCandidate {
  return {
    issueKey,
    rule: "typescript:S1481",
    type: "CODE_SMELL",
    severity: "MINOR",
    component: "acme_widget:src/app.ts",
    filePath: "src/app.ts",
    line: 2,
    effort: "5min",
    message: "Remove unused variable",
    multiFileFlow: false
  };
}

function makeConfig(root: string, targetRepoDir: string, overrides: Partial<CrewConfig> = {}): CrewConfig {
  const base = loadConfig({
    TARGET_REPO: "acme/widget",
    TARGET_REPO_DIR: targetRepoDir,
    TARGET_BASE_BRANCH: "main",
    SONAR_ORG: "acme",
    SONAR_TARGET_PROJECT_KEY: "acme_widget",
    SONAR_TOKEN: "sonar-tok",
    GITHUB_TOKEN: "gh-tok",
    NIGHT_CREW_STATE_DIR: join(root, "state"),
    NIGHT_CREW_WORKSPACES_DIR: join(root, "workspaces"),
    NIGHT_CREW_RUNS_DIR: join(root, "runs"),
    MAX_JOBS_PER_RUN: "1",
    COOLDOWN_SEC: "0",
    RUN_DURATION_HOURS: "1"
  });
  return { ...base, ...overrides };
}

async function initTempRepo(root: string): Promise<string> {
  const repoDir = join(root, "target-repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "app.ts"), "export const x = 1;\n", "utf8");
  await runGit(execCommand, repoDir, ["init", "-b", "main"]);
  await runGit(execCommand, repoDir, ["config", "user.email", "t@example.com"]);
  await runGit(execCommand, repoDir, ["config", "user.name", "Test"]);
  await runGit(execCommand, repoDir, ["add", "."]);
  await runGit(execCommand, repoDir, ["commit", "-m", "init"]);
  return repoDir;
}

describe("Pre-push Reviewer agent (hard checks, Omega LLM review, fail-closed, resume)", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-rev-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it("rejects every deterministic hard-check violation regardless of LLM verdict", async () => {
    const issue = makeIssueInput();
    const fix = makeFixResult();

    for (const marker of [
      "+ // NOSONAR",
      "+ /* eslint-disable-next-line */",
      "+ // @ts-ignore",
      "+ // @ts-nocheck",
      "+ // istanbul ignore next"
    ]) {
      const reasons = evaluateReviewHardChecks({
        issue,
        fix,
        diffText: `diff --git a/src/app.ts b/src/app.ts\n${marker}\n`
      });
      expect(reasons.some((r) => r.includes("suppression marker"))).toBe(true);
    }

    expect(
      evaluateReviewHardChecks({
        issue,
        fix: makeFixResult({ changedFiles: ["tests/app.test.ts"] }),
        diffText: ""
      }).some((r) => r.includes("test file"))
    ).toBe(true);

    expect(
      evaluateReviewHardChecks({
        issue,
        fix: makeFixResult({ changedFiles: [".github/workflows/build.yml"] }),
        diffText: ""
      }).some((r) => r.includes("protected config"))
    ).toBe(true);

    // Allowed if the flagged issue itself is in that config file (and no deps added)
    expect(
      evaluateReviewHardChecks({
        issue: makeIssueInput({ filePath: "tsconfig.json" }),
        fix: makeFixResult({ changedFiles: ["tsconfig.json"] }),
        diffText: "diff --git a/tsconfig.json b/tsconfig.json\n+  \"strict\": true\n"
      })
    ).toEqual([]);

    // Adding dependencies rejected even if package.json was flagged
    expect(
      evaluateReviewHardChecks({
        issue: makeIssueInput({ filePath: "package.json" }),
        fix: makeFixResult({ changedFiles: ["package.json"] }),
        diffText: 'diff --git a/package.json b/package.json\n+"dependencies": {\n+"evil": "^1.0.0"\n'
      }).some((r) => r.includes("dependencies"))
    ).toBe(true);

    // Secret additions rejected
    expect(
      evaluateReviewHardChecks({
        issue,
        fix,
        diffText: '+const token = "ghp_1234567890abcdef";\n'
      }).some((r) => r.includes("secret"))
    ).toBe(true);

    // Hard check overrides approving LLM without calling it
    let llmCalled = false;
    const approvingModel = functionModel({
      id: "test:approve",
      respond: () => {
        llmCalled = true;
        return {
          content: JSON.stringify({
            verdict: "approve",
            scopeOk: true,
            behaviorRisk: "low",
            reasons: ["looks fine"]
          })
        };
      }
    });
    const reviewer = createOmegaReviewer({ provider: approvingModel });
    const decision = await reviewer.review({
      issue,
      fix,
      diffText: "+// NOSONAR\n"
    });
    expect(llmCalled).toBe(false);
    expect(decision.verdict).toBe("reject");
    expect(decision.source).toBe("hard_check");

    expect(truncateDiffForReview("abc", 10)).toBe("abc");
    expect(truncateDiffForReview("x".repeat(50), 10)).toContain("truncated, 40 chars omitted");
  });

  it("handles LLM approve, reject, risk/scope coercion, and fail-closed review_unavailable", async () => {
    const issue = makeIssueInput();
    const fix = makeFixResult();
    const diffText = "diff --git a/src/app.ts b/src/app.ts\n-const unused = 1;\n";

    const approveReviewer = createOmegaReviewer({
      provider: functionModel({
        id: "test:rev-ok",
        respond: () => ({
          content: JSON.stringify({
            verdict: "approve",
            scopeOk: true,
            behaviorRisk: "low",
            reasons: ["clean localized removal"]
          })
        })
      })
    });
    const okDecision = await approveReviewer.review({ issue, fix, diffText });
    expect(okDecision.verdict).toBe("approve");
    expect(okDecision.source).toBe("llm");

    const highRiskReviewer = createOmegaReviewer({
      provider: functionModel({
        id: "test:rev-risk",
        respond: () => ({
          content: JSON.stringify({
            verdict: "approve",
            scopeOk: true,
            behaviorRisk: "high",
            reasons: ["altered control flow"]
          })
        })
      })
    });
    const coerced = await highRiskReviewer.review({ issue, fix, diffText });
    expect(coerced.verdict).toBe("reject");

    const downReviewer = createOmegaReviewer({
      provider: functionModel({
        id: "test:rev-down",
        respond: () => {
          throw new Error("503 service unavailable");
        }
      })
    });
    await expect(downReviewer.review({ issue, fix, diffText })).rejects.toThrow(
      ReviewUnavailableError
    );
  });

  it("resets worktree on rejection, persists decision across resume without re-review/push, and reports in MD/HTML", async () => {
    const root = makeRoot();
    const repoDir = await initTempRepo(root);
    const config = makeConfig(root, repoDir);
    const issue = makeScoutIssue("SQ-REV-REJ");

    let verifierCalled = 0;
    let reviewCalls = 0;
    const wtDir = join(config.workspacesDir, "SQ-REV-REJ");

    const scout: ScoutAgent = {
      role: "scout",
      discover: () =>
        Promise.resolve({
          totalFetched: 1,
          skippedInLedger: 0,
          issues: [issue],
          scannedAt: new Date().toISOString()
        }),
      fetchIssueByKey: () => Promise.resolve(issue),
      fetchRuleDescription: () => Promise.resolve("desc")
    };
    const planner: PlannerAgent = {
      role: "planner",
      planBatch: () =>
        Promise.resolve({
          approved: [{ issue, reason: "ok", riskScore: 1, estimatedEffortMin: 5 }],
          skipped: [],
          needsYou: []
        })
    };

    const summary = await runNightCrew({
      config,
      runId: "run-rev-reject",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer: {
        role: "fixer",
        async applyFix(inp) {
          await execCommand("git", [
            "-C",
            repoDir,
            "worktree",
            "add",
            "-b",
            `nightshift/fix-${inp.issueKey}`,
            wtDir,
            "main"
          ]);
          writeFileSync(join(wtDir, "src", "app.ts"), "// NOSONAR\nexport const x = 2;\n", "utf8");
          const diff = await readWorktreeDiff(wtDir, execCommand);
          expect(diff).toContain("NOSONAR");
          return {
            status: "fixed",
            issueKey: inp.issueKey,
            branchName: `nightshift/fix-${inp.issueKey}`,
            worktreePath: wtDir,
            changedFiles: ["src/app.ts"],
            diffLines: 2,
            summary: "suppressed"
          };
        }
      },
      reviewer: {
        role: "reviewer",
        review: (inp) => {
          reviewCalls += 1;
          return createOmegaReviewer({
            provider: functionModel({
              id: "test:unused",
              respond: () => ({ content: "{}" })
            })
          }).review(inp);
        }
      },
      verifier: {
        role: "verifier",
        verify: () => {
          verifierCalled += 1;
          throw new Error("must not push rejected diff");
        }
      }
    });

    expect(reviewCalls).toBe(1);
    expect(verifierCalled).toBe(0);
    expect(summary.counts.rejectedByReview).toBe(1);
    // Worktree was reset back to clean main
    expect(readFileSync(join(wtDir, "src", "app.ts"), "utf8")).toBe("export const x = 1;\n");

    const store = new JobStore(config.stateDir);
    const job = store.getByIssueKey("SQ-REV-REJ");
    expect(job?.reviewDecision?.verdict).toBe("reject");

    // Verify RunFacts & HTML/MD report reflect rejected_by_review
    const facts = loadRunFacts({
      runsDir: config.runsDir,
      stateDir: config.stateDir,
      runId: "run-rev-reject"
    });
    expect(facts.counts.rejectedByReview).toBe(1);
    const md = renderMarkdownReport(facts, {
      headline: "0 PRs.",
      oneLiner: "Review rejected 1.",
      crashStory: "None."
    });
    const html = renderHtmlReport(facts, {
      headline: "0 PRs.",
      oneLiner: "Review rejected 1.",
      crashStory: "None."
    });
    expect(md).toContain("Rejected by Review");
    expect(md).toContain("rejected_by_review");
    expect(html).toContain("Rejected by review");

    // Simulate crash before verified checkpoint with persisted reject decision -> resume MUST NOT re-review or push
    const logger2 = new JsonlStepLogger({ runsDir: config.runsDir, fileName: "resume-rej.jsonl" });
    const wfRunner = createCrewWorkflowRunner({
      stateDir: config.stateDir,
      logger: logger2,
      handlers: {
        discovered: () => ({ step: "discovered" }),
        planned: () => ({ step: "planned" }),
        fixed: () => ({ step: "fixed" }),
        verified: (inp) => {
          const persisted = store.get(typeof inp.jobId === "string" ? inp.jobId : "")?.reviewDecision;
          if (persisted?.verdict === "reject") {
            return { step: "verified", status: "failed", reason: "rejected_by_review" };
          }
          reviewCalls += 1;
          return { step: "verified" };
        },
        pr_opened: () => ({ step: "pr_opened" }),
        reported: () => ({ step: "reported" })
      }
    });
    await wfRunner.runOrResumeJob({
      jobId: job?.jobId ?? "j",
      issueKey: "SQ-REV-REJ",
      branchName: "nightshift/fix-SQ-REV-REJ"
    });
    expect(reviewCalls).toBe(1);
  });

  it("fails closed and defers job on review_unavailable without pushing", async () => {
    const root = makeRoot();
    const repoDir = await initTempRepo(root);
    const config = makeConfig(root, repoDir, { maxConsecutiveFailures: 1 });
    const issue = makeScoutIssue("SQ-REV-DOWN");
    let verifierCalled = 0;

    const summary = await runNightCrew({
      config,
      runId: "run-rev-unavail",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout: {
        role: "scout",
        discover: () =>
          Promise.resolve({
            totalFetched: 1,
            skippedInLedger: 0,
            issues: [issue],
            scannedAt: new Date().toISOString()
          }),
        fetchIssueByKey: () => Promise.resolve(issue),
        fetchRuleDescription: () => Promise.resolve("desc")
      },
      planner: {
        role: "planner",
        planBatch: () =>
          Promise.resolve({
            approved: [{ issue, reason: "ok", riskScore: 1, estimatedEffortMin: 5 }],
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
            worktreePath: repoDir,
            changedFiles: ["src/app.ts"],
            diffLines: 1,
            summary: "ok"
          })
      },
      readDiffFn: () => Promise.resolve("+const y = 2;\n"),
      reviewer: {
        role: "reviewer",
        review: () => Promise.reject(new ReviewUnavailableError("review_unavailable: down"))
      },
      verifier: {
        role: "verifier",
        verify: () => {
          verifierCalled += 1;
          throw new Error("must not push when review unavailable");
        }
      }
    });

    expect(verifierCalled).toBe(0);
    expect(summary.status).toBe("halted");
    const events = readFileSync(summary.logFilePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as CrewLogEvent);
    expect(events.some((e) => e.event === "review.unavailable")).toBe(true);
  });

  it("matches grouped TEST_FILE_PATTERN accurately and checks dependencies linearly on 50k adversarial input", () => {
    for (const matchPath of ["tests/a.ts", "src/__tests__/b.ts", "c.test.ts", "d.spec.js"]) {
      expect(TEST_FILE_PATTERN.test(matchPath)).toBe(true);
    }
    for (const nonMatchPath of ["src/attests.ts", "src/contest.ts", "latest.ts"]) {
      expect(TEST_FILE_PATTERN.test(nonMatchPath)).toBe(false);
    }

    expect(
      checkAddedDependencies('diff --git a/package.json b/package.json\n+  "lodash": "^4.17.21",\n')
    ).toBe(true);
    expect(
      checkAddedDependencies('diff --git a/package.json b/package.json\n+  "description": "hello",\n+  plain line without colon\n+  badkey: "^1.0.0"\n')
    ).toBe(false);

    // ~50,000-char adversarial line without trailing quote/version match
    const adversarial = `diff --git a/package.json b/package.json\n+${" ".repeat(25_000)}"a": "1${" ".repeat(25_000)}\n`;
    expect(checkAddedDependencies(adversarial)).toBe(false);
  });
});

