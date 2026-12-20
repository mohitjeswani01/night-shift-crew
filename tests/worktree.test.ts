import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execCommand, runGit } from "../src/exec.js";
import {
  branchNameForIssue,
  ensureIssueWorktree,
  measureWorktreeDiff,
  resetWorktree,
  sanitizeIssueKey,
  worktreePathForIssue
} from "../src/worktree.js";

async function initTempRepo(root: string): Promise<string> {
  const repoDir = join(root, "repo");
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

describe("worktree manager", () => {
  const dirs: string[] = [];

  function makeTempRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-wt-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes issue keys into deterministic branch names and paths", () => {
    expect(sanitizeIssueKey("AYx12/..bad")).toBe("AYx12_..bad");
    expect(sanitizeIssueKey("..hidden")).toBe("_hidden");
    expect(branchNameForIssue("SQ-101")).toBe("nightshift/fix-SQ-101");
    expect(worktreePathForIssue("/tmp/ws", "SQ-101")).toContain("SQ-101");
    expect(() => sanitizeIssueKey("   ")).toThrow("issueKey must not be blank");
    expect(() => sanitizeIssueKey(".")).toThrow("Invalid issueKey");
  });

  it("creates, reuses, and resets worktrees across crashes without altering base repo", async () => {
    const root = makeTempRoot();
    const repoDir = await initTempRepo(root);
    const workspacesDir = join(root, "workspaces");

    const first = await ensureIssueWorktree({
      targetRepoDir: repoDir,
      workspacesDir,
      baseBranch: "main",
      issueKey: "SQ-55",
      runCommand: execCommand
    });
    expect(first.branchName).toBe("nightshift/fix-SQ-55");

    // Simulate a dirty mid-fix crash in the worktree (modified + untracked file).
    writeFileSync(join(first.worktreePath, "src", "target.ts"), "dirty\n", "utf8");
    writeFileSync(join(first.worktreePath, "leftover.tmp"), "junk\nline2\n", "utf8");

    const dirtyDiff = await measureWorktreeDiff(first.worktreePath, execCommand);
    expect(dirtyDiff.changedFiles).toEqual(["src/target.ts", "leftover.tmp"]);
    expect(dirtyDiff.diffLines).toBeGreaterThan(2);

    // Re-running ensureIssueWorktree resets cleanly to baseBranch.
    const second = await ensureIssueWorktree({
      targetRepoDir: repoDir,
      workspacesDir,
      baseBranch: "main",
      issueKey: "SQ-55",
      runCommand: execCommand
    });
    expect(second.worktreePath).toBe(first.worktreePath);
    expect(readFileSync(join(second.worktreePath, "src", "target.ts"), "utf8")).toContain(
      "const unused = 1;"
    );

    const cleanDiff = await measureWorktreeDiff(second.worktreePath, execCommand);
    expect(cleanDiff).toEqual({ changedFiles: [], diffLines: 0 });

    // Remove worktree directory only (branch remains), then recreate via existing branch.
    await runGit(execCommand, repoDir, ["worktree", "remove", "--force", second.worktreePath]);
    const third = await ensureIssueWorktree({
      targetRepoDir: repoDir,
      workspacesDir,
      baseBranch: "main",
      issueKey: "SQ-55",
      runCommand: execCommand
    });
    expect(third.branchName).toBe("nightshift/fix-SQ-55");

    await resetWorktree(third.worktreePath, "main", execCommand);
    expect((await measureWorktreeDiff(third.worktreePath, execCommand)).changedFiles).toEqual([]);

    await expect(
      execCommand("nonexistent-command-xyz-12345", [])
    ).rejects.toThrow();
    await expect(
      runGit(execCommand, repoDir, ["rev-parse", "--verify", "missing-ref-xyz"])
    ).rejects.toThrow("git rev-parse --verify missing-ref-xyz failed");
  });
});

