import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execCommand, runGit } from "../src/exec.js";
import type { HttpFetch } from "../src/http.js";
import {
  createTirionFixer,
  createSonarVerifier,
  loadConfig,
  runNightCrew,
  type CrewConfig,
  type CrewLogEvent,
  type PlannerAgent,
  type ScoutAgent,
  type SonarIssueCandidate
} from "../src/index.js";

const STUB_CLI = resolve("tests/fixtures/tirion-stub.mjs");

class SimulatedCrashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SimulatedCrashError";
  }
}

async function initTempRepoWithBareOrigin(root: string): Promise<{
  bareDir: string;
  cloneDir: string;
}> {
  const bareDir = join(root, "origin.git");
  const cloneDir = join(root, "target-repo");
  mkdirSync(bareDir, { recursive: true });
  await runGit(execCommand, bareDir, ["init", "--bare", "-b", "main"]);
  await execCommand("git", ["clone", bareDir, cloneDir], { timeoutMs: 15_000 });
  await runGit(execCommand, cloneDir, ["config", "user.email", "test@example.com"]);
  await runGit(execCommand, cloneDir, ["config", "user.name", "Test"]);
  mkdirSync(join(cloneDir, "src"), { recursive: true });
  writeFileSync(
    join(cloneDir, "src", "target.ts"),
    "export function answer(): number {\n  const unused = 1;\n  return 2;\n}\n",
    "utf8"
  );
  await runGit(execCommand, cloneDir, ["add", "."]);
  await runGit(execCommand, cloneDir, ["commit", "-m", "initial"]);
  await runGit(execCommand, cloneDir, ["push", "-u", "origin", "main"]);
  return { bareDir, cloneDir };
}

function makeConfig(root: string, targetRepoDir: string): CrewConfig {
  return loadConfig({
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
    RUN_DURATION_HOURS: "1",
    TIRION_COMMAND: process.execPath
  });
}

function makeIssue(issueKey: string): SonarIssueCandidate {
  return {
    issueKey,
    rule: "typescript:S1481",
    type: "CODE_SMELL",
    severity: "MINOR",
    component: "acme_widget:src/target.ts",
    filePath: "src/target.ts",
    line: 2,
    effort: "5min",
    message: "Remove unused variable",
    multiFileFlow: false
  };
}

function makeScoutAndPlanner(issue: SonarIssueCandidate): {
  scout: ScoutAgent;
  planner: PlannerAgent;
} {
  return {
    scout: {
      role: "scout",
      discover: () =>
        Promise.resolve({ totalFetched: 1, skippedInLedger: 0, issues: [issue], scannedAt: new Date().toISOString() }),
      fetchIssueByKey: () => Promise.resolve(issue),
      fetchRuleDescription: () => Promise.resolve("Remove unused variable")
    },
    planner: {
      role: "planner",
      planBatch: () =>
        Promise.resolve({
          approved: [{ issue, reason: "safe single file", riskScore: 1, estimatedEffortMin: 5 }],
          skipped: [],
          needsYou: []
        })
    }
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("crash-safety proofs across all death points", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-crash-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it("proof (a): died mid-Fixer resets dirty worktree and re-runs Fixer without repeating earlier steps", async () => {
    const root = makeRoot();
    const { cloneDir } = await initTempRepoWithBareOrigin(root);
    const config = makeConfig(root, cloneDir);
    const issue = makeIssue("CRASH-A");
    const { scout, planner } = makeScoutAndPlanner(issue);

    let fixerCalls = 0;
    const realFixer = createTirionFixer({
      targetRepoDir: cloneDir,
      workspacesDir: config.workspacesDir,
      stateDir: config.stateDir,
      baseBranch: "main",
      maxFilesPerFix: config.maxFilesPerFix,
      maxDiffLines: config.maxDiffLines,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI]
    });

    const crashingFixer = {
      role: "fixer" as const,
      async applyFix(inp: Parameters<typeof realFixer.applyFix>[0]) {
        fixerCalls += 1;
        if (fixerCalls === 1) {
          const wtDir = join(config.workspacesDir, inp.issueKey);
          await execCommand(
            "git",
            ["-C", cloneDir, "worktree", "add", "-b", `nightshift/fix-${inp.issueKey}`, wtDir, "main"]
          );
          writeFileSync(join(wtDir, "leftover-dirty.txt"), "half-written", "utf8");
          throw new SimulatedCrashError("SIGKILL mid-Fixer");
        }
        return realFixer.applyFix(inp);
      }
    };

    const verifier = createSonarVerifier({
      targetRepo: "acme/widget",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_widget",
      sonarToken: "sonar-tok",
      githubToken: "gh-tok",
      gatePollIntervalMs: 1,
      fetchFn: (url, init) => {
        const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (target.includes("/pulls?") && (init?.method ?? "GET") === "GET") {
          return Promise.resolve(jsonRes([]));
        }
        if (target.endsWith("/pulls") && init?.method === "POST") {
          return Promise.resolve(jsonRes({ number: 11, html_url: "https://github.com/acme/widget/pull/11" }, 201));
        }
        if (target.includes("/labels") || target.includes("/comments")) {
          return Promise.resolve(jsonRes({}, 201));
        }
        if (target.includes("/api/qualitygates/project_status")) {
          return Promise.resolve(jsonRes({ projectStatus: { status: "OK", conditions: [] } }));
        }
        return Promise.resolve(jsonRes({}));
      }
    });

    const approveReviewer = {
      role: "reviewer" as const,
      review: () =>
        Promise.resolve({
          verdict: "approve" as const,
          scopeOk: true,
          behaviorRisk: "low" as const,
          reasons: ["ok"],
          source: "llm" as const,
          reviewedAt: new Date().toISOString()
        })
    };

    // Run 1 crashes mid-Fixer
    await runNightCrew({
      config,
      runId: "crash-a-1",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer: crashingFixer,
      reviewer: approveReviewer,
      verifier
    });

    const wtDir = join(config.workspacesDir, "CRASH-A");
    expect(existsSync(join(wtDir, "leftover-dirty.txt"))).toBe(true);

    // Run 2 resumes: resets dirty worktree, runs Fixer cleanly, opens PR, passes gate
    const resumed = await runNightCrew({
      config,
      runId: "crash-a-2",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer: crashingFixer,
      reviewer: approveReviewer,
      verifier
    });

    expect(fixerCalls).toBe(2);
    expect(resumed.resumedJobs).toBe(1);
    expect(resumed.counts.completed).toBe(1);
    expect(existsSync(join(wtDir, "leftover-dirty.txt"))).toBe(false);
    const events = readFileSync(resumed.logFilePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as CrewLogEvent);
    expect(events.some((e) => e.event === "run.resumed" && e.stepProgress === "step 2/6")).toBe(true);
  });

  it("proof (b): died after fixed checkpoint does NOT re-run Fixer", async () => {
    const root = makeRoot();
    const { cloneDir } = await initTempRepoWithBareOrigin(root);
    const config = makeConfig(root, cloneDir);
    const issue = makeIssue("CRASH-B");
    const { scout, planner } = makeScoutAndPlanner(issue);

    let fixerCalls = 0;
    const realFixer = createTirionFixer({
      targetRepoDir: cloneDir,
      workspacesDir: config.workspacesDir,
      stateDir: config.stateDir,
      baseBranch: "main",
      maxFilesPerFix: config.maxFilesPerFix,
      maxDiffLines: config.maxDiffLines,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI]
    });
    const countedFixer = {
      role: "fixer" as const,
      async applyFix(inp: Parameters<typeof realFixer.applyFix>[0]) {
        fixerCalls += 1;
        return realFixer.applyFix(inp);
      }
    };

    let verifyCalls = 0;
    const realVerifier = createSonarVerifier({
      targetRepo: "acme/widget",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_widget",
      sonarToken: "sonar-tok",
      githubToken: "gh-tok",
      gatePollIntervalMs: 1,
      fetchFn: (url, init) => {
        const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (target.includes("/pulls?") && (init?.method ?? "GET") === "GET") {
          return Promise.resolve(jsonRes([]));
        }
        if (target.endsWith("/pulls") && init?.method === "POST") {
          return Promise.resolve(jsonRes({ number: 22, html_url: "https://github.com/acme/widget/pull/22" }, 201));
        }
        if (target.includes("/labels") || target.includes("/comments")) {
          return Promise.resolve(jsonRes({}, 201));
        }
        if (target.includes("/api/qualitygates/project_status")) {
          return Promise.resolve(jsonRes({ projectStatus: { status: "OK", conditions: [] } }));
        }
        return Promise.resolve(jsonRes({}));
      }
    });

    const verifierCrashAtStart = {
      role: "verifier" as const,
      async verify(inp: Parameters<typeof realVerifier.verify>[0]) {
        verifyCalls += 1;
        if (verifyCalls === 1) {
          throw new SimulatedCrashError("SIGKILL right after fixed checkpoint");
        }
        return realVerifier.verify(inp);
      }
    };

    const approveReviewer = {
      role: "reviewer" as const,
      review: () =>
        Promise.resolve({
          verdict: "approve" as const,
          scopeOk: true,
          behaviorRisk: "low" as const,
          reasons: ["ok"],
          source: "llm" as const,
          reviewedAt: new Date().toISOString()
        })
    };

    await runNightCrew({
      config,
      runId: "crash-b-1",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer: countedFixer,
      reviewer: approveReviewer,
      verifier: verifierCrashAtStart
    });
    expect(fixerCalls).toBe(1);

    const resumed = await runNightCrew({
      config,
      runId: "crash-b-2",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer: countedFixer,
      reviewer: approveReviewer,
      verifier: verifierCrashAtStart
    });

    // Fixer was NEVER re-run after fixed checkpoint
    expect(fixerCalls).toBe(1);
    expect(verifyCalls).toBe(2);
    expect(resumed.counts.completed).toBe(1);
  });

  it("proofs (c), (d), and (e): crash after push before PR, crash after PR before checkpoint, and crash mid-gate-poll all converge idempotently", async () => {
    const root = makeRoot();
    const { cloneDir } = await initTempRepoWithBareOrigin(root);
    const config = makeConfig(root, cloneDir);
    const issue = makeIssue("CRASH-CDE");
    const { scout, planner } = makeScoutAndPlanner(issue);

    const fixer = createTirionFixer({
      targetRepoDir: cloneDir,
      workspacesDir: config.workspacesDir,
      stateDir: config.stateDir,
      baseBranch: "main",
      maxFilesPerFix: config.maxFilesPerFix,
      maxDiffLines: config.maxDiffLines,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI]
    });

    let openPr: { number: number; html_url: string; head: { ref: string } } | null = null;
    let postPullCalls = 0;
    let phase = 1; // 1=fail right before PR creation, 2=create PR then fail mid-gate-poll, 3=succeed
    let pollAttempts = 0;

    const fetchFn: HttpFetch = (url, init) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      const method = init?.method ?? "GET";

      if (target.includes("/pulls?") && method === "GET") {
        return Promise.resolve(jsonRes(openPr ? [openPr] : []));
      }
      if (target.endsWith("/pulls") && method === "POST") {
        if (phase === 1) {
          return Promise.reject(new SimulatedCrashError("died after git push before PR created"));
        }
        postPullCalls += 1;
        openPr = {
          number: 77,
          html_url: "https://github.com/acme/widget/pull/77",
          head: { ref: "nightshift/fix-CRASH-CDE" }
        };
        return Promise.resolve(jsonRes(openPr, 201));
      }
      if (target.includes("/labels")) {
        return Promise.resolve(jsonRes({}, 201));
      }
      if (target.includes("/comments")) {
        return Promise.resolve(jsonRes({}, 201));
      }
      if (target.includes("/api/qualitygates/project_status")) {
        pollAttempts += 1;
        if (phase === 2) {
          return Promise.reject(new SimulatedCrashError("died after PR existed during gate polling"));
        }
        if (pollAttempts < 4) {
          return Promise.resolve(jsonRes({ projectStatus: { status: "NONE" } }));
        }
        return Promise.resolve(jsonRes({ projectStatus: { status: "OK", conditions: [] } }));
      }
      return Promise.resolve(jsonRes({}));
    };

    const verifier = createSonarVerifier({
      targetRepo: "acme/widget",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_widget",
      sonarToken: "sonar-tok",
      githubToken: "gh-tok",
      gatePollIntervalMs: 1,
      fetchFn
    });

    const approveReviewer = {
      role: "reviewer" as const,
      review: () =>
        Promise.resolve({
          verdict: "approve" as const,
          scopeOk: true,
          behaviorRisk: "low" as const,
          reasons: ["ok"],
          source: "llm" as const,
          reviewedAt: new Date().toISOString()
        })
    };

    // Crash (c): branch was pushed to origin.git, then killed before PR existed
    await runNightCrew({
      config,
      runId: "crash-c",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer,
      reviewer: approveReviewer,
      verifier
    });
    expect(postPullCalls).toBe(0);

    // Crash (d) & (e): resumes, creates PR #77 once, then crashes during gate polling
    phase = 2;
    await runNightCrew({
      config,
      runId: "crash-d-e",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer,
      reviewer: approveReviewer,
      verifier
    });
    expect(postPullCalls).toBe(1);
    expect(openPr?.number).toBe(77);

    // Recovery: resumes again, detects & reuses PR #77 (never creates a 2nd PR), resumes gate polling to OK
    phase = 3;
    const recovered = await runNightCrew({
      config,
      runId: "crash-recover",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout,
      planner,
      fixer,
      reviewer: approveReviewer,
      verifier
    });

    expect(postPullCalls).toBe(1);
    expect(pollAttempts).toBeGreaterThanOrEqual(4);
    expect(recovered.counts.completed).toBe(1);
  });
});
