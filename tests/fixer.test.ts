import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execCommand, runGit } from "../src/exec.js";
import { buildTirionPrompt, buildTirionSafeEnv, createTirionFixer, parseTirionResultJson } from "../src/fixer.js";
import { JsonlStepLogger } from "../src/logger.js";
import type { RunLogEntry } from "../src/types.js";

const STUB_CLI = resolve("tests/fixtures/tirion-stub.mjs");

async function initTempRepo(root: string): Promise<string> {
  const repoDir = join(root, "target-repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(repoDir, "src", "target.ts"),
    "export function answer(): number {\n  const unused = 1;\n  return 2;\n}\n",
    "utf8"
  );
  await runGit(execCommand, repoDir, ["init", "-b", "main"]);
  await runGit(execCommand, repoDir, ["config", "user.email", "test@example.com"]);
  await runGit(execCommand, repoDir, ["config", "user.name", "Test User"]);
  await runGit(execCommand, repoDir, ["add", "."]);
  await runGit(execCommand, repoDir, ["commit", "-m", "initial"]);
  return repoDir;
}

describe("Fixer and Tirion subagent worker", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-fixer-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it("builds a targeted prompt and parses result-json output", () => {
    const prompt = buildTirionPrompt({
      jobId: "job-1",
      issueKey: "SQ-1",
      rule: "typescript:S1481",
      message: "Remove unused local variable 'unused'.",
      filePath: "src/target.ts",
      line: 2,
      ruleDescription: "Unused local variables should be removed.",
      retryFeedback: "Quality gate failed: 1 code smell remaining."
    });

    expect(prompt).toContain("SQ-1 (typescript:S1481)");
    expect(prompt).toContain("src/target.ts:2");
    expect(prompt).toContain("Unused local variables should be removed.");
    expect(prompt).toContain("Quality gate failed: 1 code smell remaining.");
    expect(prompt).toContain("NEVER run git commands");

    expect(
      parseTirionResultJson('noise\n{"outcome":{"status":"completed"},"exit_code":0,"final_text":"ok"}\n')
    ).toEqual({
      status: "completed",
      exitCode: 0,
      finalText: "ok"
    });
    expect(parseTirionResultJson("not json\n{bad json")).toBeUndefined();
  });

  it("applies a clean fix in an isolated worktree and runs configured tests", async () => {
    const root = makeRoot();
    const repoDir = await initTempRepo(root);
    const logger = new JsonlStepLogger({
      runsDir: join(root, "runs"),
      fileName: "fixer.jsonl"
    });

    const fixer = createTirionFixer({
      targetRepoDir: repoDir,
      workspacesDir: join(root, "workspaces"),
      stateDir: join(root, "state"),
      baseBranch: "main",
      maxFilesPerFix: 2,
      maxDiffLines: 20,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI],
      tirionProvider: "github-copilot",
      tirionModel: "gpt-4o-mini",
      targetTestCommand: "node -e \"process.exit(0)\"",
      extraEnv: { TIRION_STUB_MODE: "clean" },
      logger
    });

    const result = await fixer.applyFix({
      jobId: "job-10",
      issueKey: "SQ-10",
      rule: "typescript:S1481",
      message: "Remove unused variable",
      filePath: "src/target.ts",
      line: 2
    });

    expect(result.status).toBe("fixed");
    expect(result.branchName).toBe("nightshift/fix-SQ-10");
    expect(result.changedFiles).toEqual(["src/target.ts"]);
    expect(result.diffLines).toBe(1);
    expect(result.sessionId).toBeTruthy();

    // Target repo main checkout stays untouched while worktree has the edit.
    expect(readFileSync(join(repoDir, "src", "target.ts"), "utf8")).toContain("const unused = 1;");
    expect(readFileSync(join(result.worktreePath, "src", "target.ts"), "utf8")).not.toContain(
      "unused"
    );

    const logLines = readFileSync(logger.logFilePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as RunLogEntry);
    expect(logLines.map((entry) => entry.status)).toEqual(["started", "completed"]);
  });

  it("rejects fixes exceeding MAX_FILES_PER_FIX or MAX_DIFF_LINES and resets the worktree", async () => {
    const root = makeRoot();
    const repoDir = await initTempRepo(root);
    const logger = new JsonlStepLogger({
      runsDir: join(root, "runs"),
      fileName: "guardrails.jsonl"
    });

    const tooManyFiles = createTirionFixer({
      targetRepoDir: repoDir,
      workspacesDir: join(root, "workspaces"),
      stateDir: join(root, "state"),
      baseBranch: "main",
      maxFilesPerFix: 1,
      maxDiffLines: 100,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI],
      extraEnv: { TIRION_STUB_MODE: "oversized_files" },
      logger
    });

    const fileReject = await tooManyFiles.applyFix({
      jobId: "job-11",
      issueKey: "SQ-11",
      rule: "typescript:S1481",
      message: "Remove unused",
      filePath: "src/target.ts"
    });
    expect(fileReject.status).toBe("rejected");
    expect(fileReject.reason).toContain("max_files_exceeded");
    expect(existsSync(join(fileReject.worktreePath, "extra1.ts"))).toBe(false);

    const tooManyLines = createTirionFixer({
      targetRepoDir: repoDir,
      workspacesDir: join(root, "workspaces"),
      stateDir: join(root, "state"),
      baseBranch: "main",
      maxFilesPerFix: 2,
      maxDiffLines: 5,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI],
      extraEnv: { TIRION_STUB_MODE: "oversized_lines" },
      logger
    });

    const lineReject = await tooManyLines.applyFix({
      jobId: "job-12",
      issueKey: "SQ-12",
      rule: "typescript:S1481",
      message: "Remove unused",
      filePath: "src/target.ts"
    });
    expect(lineReject.status).toBe("rejected");
    expect(lineReject.reason).toContain("max_diff_lines_exceeded");

    const noChanges = createTirionFixer({
      targetRepoDir: repoDir,
      workspacesDir: join(root, "workspaces"),
      stateDir: join(root, "state"),
      baseBranch: "main",
      maxFilesPerFix: 2,
      maxDiffLines: 50,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI],
      extraEnv: { TIRION_STUB_MODE: "no_change" }
    });

    const emptyReject = await noChanges.applyFix({
      jobId: "job-13",
      issueKey: "SQ-13",
      rule: "typescript:S1481",
      message: "Remove unused",
      filePath: "src/target.ts"
    });
    expect(emptyReject.status).toBe("rejected");
    expect(emptyReject.reason).toBe("no_changes");
  });

  it("handles tirion failures, timeouts, and failing target tests cleanly", async () => {
    const root = makeRoot();
    const repoDir = await initTempRepo(root);

    const failingWorker = createTirionFixer({
      targetRepoDir: repoDir,
      workspacesDir: join(root, "workspaces"),
      stateDir: join(root, "state"),
      baseBranch: "main",
      maxFilesPerFix: 2,
      maxDiffLines: 50,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI],
      extraEnv: { TIRION_STUB_MODE: "fail" }
    });

    const failedRes = await failingWorker.applyFix({
      jobId: "job-14",
      issueKey: "SQ-14",
      rule: "typescript:S1481",
      message: "Remove unused",
      filePath: "src/target.ts"
    });
    expect(failedRes.status).toBe("failed");
    expect(failedRes.reason).toBe("stub simulated tirion failure");

    const timeoutWorker = createTirionFixer({
      targetRepoDir: repoDir,
      workspacesDir: join(root, "workspaces"),
      stateDir: join(root, "state"),
      baseBranch: "main",
      maxFilesPerFix: 2,
      maxDiffLines: 50,
      jobTimeoutMin: 0.01,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI],
      extraEnv: { TIRION_STUB_MODE: "hang" }
    });

    const timedOut = await timeoutWorker.applyFix({
      jobId: "job-15",
      issueKey: "SQ-15",
      rule: "typescript:S1481",
      message: "Remove unused",
      filePath: "src/target.ts"
    });
    expect(timedOut.status).toBe("failed");
    expect(timedOut.reason).toContain("timed_out");

    const testFailWorker = createTirionFixer({
      targetRepoDir: repoDir,
      workspacesDir: join(root, "workspaces"),
      stateDir: join(root, "state"),
      baseBranch: "main",
      maxFilesPerFix: 2,
      maxDiffLines: 50,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI],
      targetTestCommand: "node -e \"console.error('boom'); process.exit(2)\"",
      extraEnv: { TIRION_STUB_MODE: "clean" }
    });

    const testFail = await testFailWorker.applyFix({
      jobId: "job-16",
      issueKey: "SQ-16",
      rule: "typescript:S1481",
      message: "Remove unused",
      filePath: "src/target.ts"
    });
    expect(testFail.status).toBe("failed");
    expect(testFail.reason).toBe("tests_failed");
    expect(testFail.testOutput).toContain("boom");
    expect(readFileSync(join(testFail.worktreePath, "src", "target.ts"), "utf8")).toContain(
      "const unused = 1;"
    );
  });

  it("strips sensitive parent environment variables and fails fast on deprecated models", async () => {
    const root = makeRoot();
    const repoDir = await initTempRepo(root);

    const safeEnv = buildTirionSafeEnv({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      USER: "tester",
      GITHUB_TOKEN: "ghp_secret",
      SONAR_TOKEN: "sqp_secret",
      DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/2",
      GEMINI_API_KEY: "gemini_secret",
      GOOGLE_API_KEY: "google_secret"
    });
    expect(safeEnv).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      USER: "tester"
    });

    const originalGithub = process.env.GITHUB_TOKEN;
    const originalSonar = process.env.SONAR_TOKEN;
    const originalDiscord = process.env.DISCORD_WEBHOOK_URL;
    const originalGemini = process.env.GEMINI_API_KEY;
    process.env.GITHUB_TOKEN = "ghp_parent_secret";
    process.env.SONAR_TOKEN = "sqp_parent_secret";
    process.env.DISCORD_WEBHOOK_URL = "https://discord.com/api/webhooks/9/9";
    process.env.GEMINI_API_KEY = "AIzaParentSecret";

    try {
      const cleanWithParentSecrets = createTirionFixer({
        targetRepoDir: repoDir,
        workspacesDir: join(root, "workspaces"),
        stateDir: join(root, "state"),
        baseBranch: "main",
        maxFilesPerFix: 2,
        maxDiffLines: 50,
        jobTimeoutMin: 1,
        tirionCommand: process.execPath,
        tirionBaseArgs: [STUB_CLI],
        extraEnv: { TIRION_STUB_MODE: "clean" }
      });

      const res = await cleanWithParentSecrets.applyFix({
        jobId: "job-env",
        issueKey: "SQ-17",
        rule: "typescript:S1481",
        message: "Remove unused",
        filePath: "src/target.ts"
      });
      expect(res.status).toBe("fixed");

      const deprecatedWorker = createTirionFixer({
        targetRepoDir: repoDir,
        workspacesDir: join(root, "workspaces"),
        stateDir: join(root, "state"),
        baseBranch: "main",
        maxFilesPerFix: 2,
        maxDiffLines: 50,
        jobTimeoutMin: 1,
        tirionCommand: process.execPath,
        tirionBaseArgs: [STUB_CLI],
        extraEnv: { TIRION_STUB_MODE: "deprecated_model" }
      });

      const depRes = await deprecatedWorker.applyFix({
        jobId: "job-dep",
        issueKey: "SQ-18",
        rule: "typescript:S1481",
        message: "Remove unused",
        filePath: "src/target.ts"
      });
      expect(depRes.status).toBe("failed");
      expect(depRes.reason).toContain("model_unavailable:");
      expect(depRes.reason).toContain("model_deprecated");
    } finally {
      if (originalGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = originalGithub;
      if (originalSonar === undefined) delete process.env.SONAR_TOKEN;
      else process.env.SONAR_TOKEN = originalSonar;
      if (originalDiscord === undefined) delete process.env.DISCORD_WEBHOOK_URL;
      else process.env.DISCORD_WEBHOOK_URL = originalDiscord;
      if (originalGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalGemini;
    }
  });

  it("instructs Tirion not to run install/network/git and classifies permission prompts as skipped_needs_permission", async () => {
    const prompt = buildTirionPrompt({
      jobId: "j-perm",
      issueKey: "SQ-PERM",
      rule: "typescript:S1481",
      message: "Remove unused",
      filePath: "src/target.ts"
    });
    expect(prompt).toContain("Edit source files ONLY");
    expect(prompt).toContain("NEVER run npm/yarn/pnpm install");
    expect(prompt).toContain("NEVER run any network command");

    const root = makeRoot();
    const repoDir = await initTempRepo(root);
    const permFixer = createTirionFixer({
      targetRepoDir: repoDir,
      workspacesDir: join(root, "workspaces"),
      stateDir: join(root, "state"),
      baseBranch: "main",
      maxFilesPerFix: 2,
      maxDiffLines: 50,
      jobTimeoutMin: 1,
      tirionCommand: process.execPath,
      tirionBaseArgs: [STUB_CLI],
      extraEnv: { TIRION_STUB_MODE: "permission_prompt" }
    });

    const permRes = await permFixer.applyFix({
      jobId: "j-perm",
      issueKey: "SQ-PERM",
      rule: "typescript:S1481",
      message: "Remove unused",
      filePath: "src/target.ts"
    });
    expect(permRes.status).toBe("rejected");
    expect(permRes.reason).toContain("skipped_needs_permission:");
  });
});

