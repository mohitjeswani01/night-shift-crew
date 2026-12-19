import { join } from "node:path";
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile
} from "@future-agi/omega-core";
import type { FixerAgent, FixerIssueInput, FixerResult } from "./agents/fixer.js";
import { execCommand, type CommandRunner } from "./exec.js";
import type { JsonlStepLogger } from "./logger.js";
import {
  ensureIssueWorktree,
  measureWorktreeDiff,
  resetWorktree
} from "./worktree.js";

export interface TirionResultSummary {
  readonly status: string;
  readonly exitCode?: number;
  readonly finalText?: string;
  readonly error?: string;
}

export interface TirionFixerOptions {
  readonly targetRepoDir: string;
  readonly workspacesDir: string;
  readonly stateDir: string;
  readonly baseBranch: string;
  readonly maxFilesPerFix: number;
  readonly maxDiffLines: number;
  readonly jobTimeoutMin: number;
  readonly tirionCommand: string;
  readonly tirionBaseArgs?: readonly string[];
  readonly tirionProvider?: string;
  readonly tirionModel?: string;
  readonly targetTestCommand?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly logger?: JsonlStepLogger;
  readonly runCommand?: CommandRunner;
  readonly subagentRunner?: CommandSubagentRunner;
}

/**
 * Build a minimal, targeted prompt instructing Tirion to fix a single SonarQube issue.
 */
export function buildTirionPrompt(issue: FixerIssueInput): string {
  const lines: string[] = [
    `Fix SonarQube issue ${issue.issueKey} (${issue.rule}).`,
    `File: ${issue.filePath}${issue.line !== undefined ? `:${String(issue.line)}` : ""}`,
    `Message: ${issue.message}`
  ];

  if (issue.ruleDescription) {
    lines.push(`Rule description: ${issue.ruleDescription}`);
  }
  if (issue.retryFeedback) {
    lines.push(`Previous attempt failed quality checks:\n${issue.retryFeedback}`);
  }

  lines.push(
    "Instructions:",
    "- Make the SMALLEST possible change that resolves the issue.",
    `- Touch ONLY ${issue.filePath} unless another edit is strictly unavoidable.`,
    "- Preserve existing behavior and formatting.",
    "- Do NOT run any git commands (no git add, commit, push, checkout, or reset)."
  );

  return lines.join("\n");
}

/**
 * Extract Tirion's `--format result-json` summary object from stdout if present.
 */
export function parseTirionResultJson(
  stdout: string
): TirionResultSummary | undefined {
  for (const rawLine of stdout.split(/\r?\n/).reverse()) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null) {
        continue;
      }
      const record = parsed as Record<string, unknown>;
      const outcome = record.outcome as Record<string, unknown> | undefined;
      const status =
        typeof outcome?.status === "string"
          ? outcome.status
          : typeof record.exit_classification === "string"
            ? record.exit_classification
            : "unknown";
      return {
        status,
        ...(typeof record.exit_code === "number"
          ? { exitCode: record.exit_code }
          : {}),
        ...(typeof record.final_text === "string"
          ? { finalText: record.final_text }
          : {}),
        ...(typeof record.error === "string" ? { error: record.error } : {})
      };
    } catch {
      // Ignore non-JSON lines emitted around result-json.
    }
  }
  return undefined;
}

function buildTirionArgs(
  options: TirionFixerOptions,
  worktreePath: string,
  timeoutSec: number
): string[] {
  const args: string[] = [
    ...(options.tirionBaseArgs ?? []),
    "-C",
    worktreePath,
    "--mode",
    "build",
    "--access",
    "auto",
    "--prompt-permission-mode",
    "auto-approve-ask",
    "--in-process",
    "--ephemeral",
    "--format",
    "result-json",
    "--timeout",
    String(timeoutSec)
  ];

  if (options.tirionProvider) {
    args.push("--build-provider-profile", options.tirionProvider);
  }
  if (options.tirionModel) {
    args.push("--build-base-model", options.tirionModel);
  }
  args.push("--prompt", "-");
  return args;
}

function logFixEvent(
  logger: JsonlStepLogger | undefined,
  issue: FixerIssueInput,
  status: "started" | "completed" | "failed",
  detail?: string,
  metadata?: Readonly<Record<string, unknown>>
): void {
  logger?.logStep({
    jobId: issue.jobId,
    issueKey: issue.issueKey,
    step: "fixed",
    status,
    ...(detail !== undefined ? { detail } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  });
}

async function runTargetTests(
  testCommand: string,
  worktreePath: string,
  timeoutMs: number,
  runCommand: CommandRunner
): Promise<{ passed: boolean; output: string }> {
  const result = await runCommand(testCommand, [], {
    cwd: worktreePath,
    timeoutMs,
    shell: true
  });
  const combined = [result.stdout.trim(), result.stderr.trim()]
    .filter((part) => part.length > 0)
    .join("\n");
  return {
    passed: result.exitCode === 0,
    output: combined
  };
}

/**
 * Create a FixerAgent that executes headless Tirion inside an isolated git worktree
 * supervised by Omega's SubagentSupervisor.
 */
export function createTirionFixer(options: TirionFixerOptions): FixerAgent {
  const runCommand = options.runCommand ?? execCommand;
  const timeoutMs = options.jobTimeoutMin * 60_000;
  const timeoutSec = Math.max(1, Math.floor(timeoutMs / 1000));
  const sessionStorePath = join(options.stateDir, "subagent-sessions.json");

  return {
    role: "fixer",
    async applyFix(issue: FixerIssueInput): Promise<FixerResult> {
      const worktree = await ensureIssueWorktree({
        targetRepoDir: options.targetRepoDir,
        workspacesDir: options.workspacesDir,
        baseBranch: options.baseBranch,
        issueKey: issue.issueKey,
        runCommand
      });

      logFixEvent(options.logger, issue, "started", undefined, {
        branchName: worktree.branchName,
        worktreePath: worktree.worktreePath
      });

      const prompt = buildTirionPrompt(issue);
      const profile = createShellSubagentProfile({
        id: `tirion-${issue.issueKey}`,
        name: "Tirion Fixer Worker",
        runtime: "code-agent",
        command: options.tirionCommand,
        args: buildTirionArgs(options, worktree.worktreePath, timeoutSec),
        ...(options.extraEnv !== undefined ? { env: options.extraEnv } : {}),
        timeoutMs
      });

      const sandbox = new LocalSandbox({
        mode: "local",
        root: worktree.worktreePath,
        inheritEnv: true,
        tempDirectory: "shared"
      });
      const supervisor = new SubagentSupervisor({
        store: new FileSubagentSessionStore(sessionStorePath),
        runner: options.subagentRunner ?? new CommandSubagentRunner()
      });

      let sessionResult;
      try {
        const started = await supervisor.start({
          task: prompt,
          profile,
          sandbox
        });
        sessionResult = await supervisor.wait(started.id);
      } finally {
        supervisor.dispose();
      }

      const parsed = parseTirionResultJson(sessionResult.result?.stdout ?? "");
      if (sessionResult.status !== "succeeded") {
        await resetWorktree(
          worktree.worktreePath,
          options.baseBranch,
          runCommand
        );
        const reason =
          parsed?.error ??
          sessionResult.error ??
          `tirion_${sessionResult.status}`;
        logFixEvent(options.logger, issue, "failed", reason, {
          sessionId: sessionResult.id,
          subagentStatus: sessionResult.status
        });
        return {
          status: "failed",
          issueKey: issue.issueKey,
          branchName: worktree.branchName,
          worktreePath: worktree.worktreePath,
          changedFiles: [],
          diffLines: 0,
          summary: `Tirion failed (${sessionResult.status})`,
          reason,
          sessionId: sessionResult.id
        };
      }

      const diff = await measureWorktreeDiff(
        worktree.worktreePath,
        runCommand
      );
      const guardViolation = checkDiffGuardrails(
        diff.changedFiles,
        diff.diffLines,
        options.maxFilesPerFix,
        options.maxDiffLines
      );
      if (guardViolation !== undefined) {
        await resetWorktree(
          worktree.worktreePath,
          options.baseBranch,
          runCommand
        );
        logFixEvent(options.logger, issue, "failed", guardViolation, {
          changedFiles: diff.changedFiles,
          diffLines: diff.diffLines
        });
        return {
          status: "rejected",
          issueKey: issue.issueKey,
          branchName: worktree.branchName,
          worktreePath: worktree.worktreePath,
          changedFiles: diff.changedFiles,
          diffLines: diff.diffLines,
          summary: `Fix rejected: ${guardViolation}`,
          reason: guardViolation,
          sessionId: sessionResult.id
        };
      }

      if (options.targetTestCommand) {
        const testOutcome = await runTargetTests(
          options.targetTestCommand,
          worktree.worktreePath,
          timeoutMs,
          runCommand
        );
        if (!testOutcome.passed) {
          await resetWorktree(
            worktree.worktreePath,
            options.baseBranch,
            runCommand
          );
          logFixEvent(options.logger, issue, "failed", "tests_failed", {
            changedFiles: diff.changedFiles,
            diffLines: diff.diffLines
          });
          return {
            status: "failed",
            issueKey: issue.issueKey,
            branchName: worktree.branchName,
            worktreePath: worktree.worktreePath,
            changedFiles: diff.changedFiles,
            diffLines: diff.diffLines,
            summary: "Target repository tests failed",
            reason: "tests_failed",
            sessionId: sessionResult.id,
            testOutput: testOutcome.output
          };
        }
      }

      const summary =
        parsed?.finalText ??
        `Applied fix across ${String(diff.changedFiles.length)} file(s), ${String(diff.diffLines)} diff line(s)`;
      logFixEvent(options.logger, issue, "completed", summary, {
        changedFiles: diff.changedFiles,
        diffLines: diff.diffLines,
        sessionId: sessionResult.id
      });

      return {
        status: "fixed",
        issueKey: issue.issueKey,
        branchName: worktree.branchName,
        worktreePath: worktree.worktreePath,
        changedFiles: diff.changedFiles,
        diffLines: diff.diffLines,
        summary,
        sessionId: sessionResult.id
      };
    }
  };
}

function checkDiffGuardrails(
  changedFiles: readonly string[],
  diffLines: number,
  maxFilesPerFix: number,
  maxDiffLines: number
): string | undefined {
  if (changedFiles.length === 0) {
    return "no_changes";
  }
  if (changedFiles.length > maxFilesPerFix) {
    return `max_files_exceeded (${String(changedFiles.length)} > ${String(maxFilesPerFix)})`;
  }
  if (diffLines > maxDiffLines) {
    return `max_diff_lines_exceeded (${String(diffLines)} > ${String(maxDiffLines)})`;
  }
  return undefined;
}

