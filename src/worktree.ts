import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runGit, type CommandRunner } from "./exec.js";

export interface WorktreeSpec {
  readonly issueKey: string;
  readonly branchName: string;
  readonly worktreePath: string;
}

export interface EnsureWorktreeInput {
  readonly targetRepoDir: string;
  readonly workspacesDir: string;
  readonly baseBranch: string;
  readonly issueKey: string;
  readonly runCommand: CommandRunner;
}

export interface WorktreeDiffStats {
  readonly changedFiles: readonly string[];
  readonly diffLines: number;
}

/**
 * Convert a SonarQube issue key into a filesystem- and branch-safe slug.
 */
export function sanitizeIssueKey(issueKey: string): string {
  const trimmed = issueKey.trim();
  if (trimmed.length === 0) {
    throw new Error("issueKey must not be blank");
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "_");
  if (
    trimmed === "." ||
    trimmed === ".." ||
    !/[a-zA-Z0-9]/.test(safe)
  ) {
    throw new Error(`Invalid issueKey: ${issueKey}`);
  }
  return safe;
}

export function branchNameForIssue(issueKey: string): string {
  return `nightshift/fix-${sanitizeIssueKey(issueKey)}`;
}

export function worktreePathForIssue(
  workspacesDir: string,
  issueKey: string
): string {
  return resolve(workspacesDir, sanitizeIssueKey(issueKey));
}

async function branchExists(
  runCommand: CommandRunner,
  repoDir: string,
  branchName: string
): Promise<boolean> {
  const res = await runCommand(
    "git",
    ["-C", repoDir, "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
    { timeoutMs: 15_000 }
  );
  return res.exitCode === 0;
}

/**
 * Reset an existing worktree cleanly back to `baseBranch` and purge untracked files.
 */
export async function resetWorktree(
  worktreePath: string,
  baseBranch: string,
  runCommand: CommandRunner
): Promise<void> {
  await runGit(runCommand, worktreePath, ["reset", "--hard", baseBranch]);
  await runGit(runCommand, worktreePath, ["clean", "-fd"]);
}

/**
 * Ensure an isolated git worktree exists on `nightshift/fix-<issueKey>`.
 * If a previous crashed run left the worktree or branch behind, reset it to `baseBranch`.
 */
export async function ensureIssueWorktree(
  input: EnsureWorktreeInput
): Promise<WorktreeSpec> {
  const branchName = branchNameForIssue(input.issueKey);
  const worktreePath = worktreePathForIssue(
    input.workspacesDir,
    input.issueKey
  );
  mkdirSync(input.workspacesDir, { recursive: true });

  await runGit(input.runCommand, input.targetRepoDir, ["worktree", "prune"]);

  if (existsSync(join(worktreePath, ".git"))) {
    await resetWorktree(worktreePath, input.baseBranch, input.runCommand);
    return { issueKey: input.issueKey, branchName, worktreePath };
  }

  const hasBranch = await branchExists(
    input.runCommand,
    input.targetRepoDir,
    branchName
  );
  if (hasBranch) {
    await runGit(input.runCommand, input.targetRepoDir, [
      "worktree",
      "add",
      worktreePath,
      branchName
    ]);
    await resetWorktree(worktreePath, input.baseBranch, input.runCommand);
  } else {
    await runGit(input.runCommand, input.targetRepoDir, [
      "worktree",
      "add",
      "-b",
      branchName,
      worktreePath,
      input.baseBranch
    ]);
  }

  return { issueKey: input.issueKey, branchName, worktreePath };
}

function parsePorcelainFiles(stdout: string): string[] {
  const files: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) {
      continue;
    }
    const pathPart = rawLine.slice(3).trim();
    const renamedIndex = pathPart.indexOf(" -> ");
    const file =
      renamedIndex === -1 ? pathPart : pathPart.slice(renamedIndex + 4).trim();
    if (file.length > 0) {
      files.push(file);
    }
  }
  return files;
}

function parseNumstatLines(stdout: string): number {
  let total = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const [addedRaw, deletedRaw] = line.split("\t");
    const added = Number.parseInt(addedRaw ?? "0", 10);
    const deleted = Number.parseInt(deletedRaw ?? "0", 10);
    if (Number.isFinite(added)) {
      total += added;
    }
    if (Number.isFinite(deleted)) {
      total += deleted;
    }
  }
  return total;
}

function countUntrackedLines(worktreePath: string, stdout: string): number {
  let total = 0;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine.startsWith("?? ")) {
      continue;
    }
    const file = rawLine.slice(3).trim();
    if (!file) {
      continue;
    }
    const content = readFileSync(join(worktreePath, file), "utf8");
    total += content.length === 0 ? 0 : content.split(/\r?\n/).length;
  }
  return total;
}

/**
 * Measure changed files and changed lines (staged, unstaged, and untracked) in a worktree.
 */
export async function measureWorktreeDiff(
  worktreePath: string,
  runCommand: CommandRunner
): Promise<WorktreeDiffStats> {
  const status = await runGit(runCommand, worktreePath, [
    "status",
    "--porcelain"
  ]);
  const changedFiles = parsePorcelainFiles(status.stdout);
  const numstat = await runGit(runCommand, worktreePath, [
    "diff",
    "--numstat",
    "HEAD"
  ]);
  const diffLines =
    parseNumstatLines(numstat.stdout) +
    countUntrackedLines(worktreePath, status.stdout);

  return { changedFiles, diffLines };
}

