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

/**
 * Explicit environment allowlist forwarded to the Tirion worker child process.
 * Secrets such as GITHUB_TOKEN, SONAR_TOKEN, DISCORD_WEBHOOK_URL, and GEMINI/GOOGLE
 * keys are never forwarded; Tirion reads its own login from HOME / TIRION_HOME.
 */
export const TIRION_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "TERM",
  "TMPDIR",
  "SHELL",
  "TIRION_HOME"
] as const;

const MODEL_UNAVAILABLE_PATTERN =
  /model_deprecated|model_not_found|model.*deprecated|unknown model|not available/i;

const PERMISSION_PROMPT_PATTERN =
  /permission|fail-on-ask|approval required|requires approval|not permitted/i;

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
  readonly sourceEnv?: NodeJS.ProcessEnv;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly logger?: JsonlStepLogger;
  readonly runCommand?: CommandRunner;
  readonly subagentRunner?: CommandSubagentRunner;
}

/**
 * Build an explicit allowlisted environment for Tirion without leaking host secrets.
 */
export function buildTirionSafeEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Readonly<Record<string, string>>
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of TIRION_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (val !== undefined && val.length > 0) {
      safe[key] = val;
    }
  }
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      safe[key] = val;
    }
  }
  return safe;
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
    "- Edit source files ONLY; NEVER run npm/yarn/pnpm install, NEVER run any network command, and NEVER run git commands (no git add, commit, push, checkout, or reset)."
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
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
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

function classifyFailureReason(
  parsed: TirionResultSummary | undefined,
  stderr: string,
  fallbackError: string | undefined,
  status: string
): string {
  const raw =
    parsed?.error ??
    (stderr.trim().length > 0 ? stderr.trim() : undefined) ??
    fallbackError ??
    `tirion_${status}`;

  if (MODEL_UNAVAILABLE_PATTERN.test(raw)) {
    return `model_unavailable: ${raw}`;
  }
  if (PERMISSION_PROMPT_PATTERN.test(raw)) {
    return `skipped_needs_permission: ${raw}`;
  }
  return raw;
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
 * supervised by Omega's SubagentSupervisor with an explicit allowlisted environment.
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
        env: buildTirionSafeEnv(options.sourceEnv, options.extraEnv),
        timeoutMs
      });

      const sandbox = new LocalSandbox({
        mode: "local",
        root: worktree.worktreePath,
        inheritEnv: false,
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
        const reason = classifyFailureReason(
          parsed,
          sessionResult.result?.stderr ?? "",
          sessionResult.error,
          sessionResult.status
        );
        logFixEvent(options.logger, issue, "failed", reason, {
          sessionId: sessionResult.id,
          subagentStatus: sessionResult.status
        });
        return {
          status: reason.startsWith("skipped_needs_permission")
            ? "rejected"
            : "failed",
          issueKey: issue.issueKey,
          branchName: worktree.branchName,
          worktreePath: worktree.worktreePath,
          changedFiles: [],
          diffLines: 0,
          summary: reason.startsWith("skipped_needs_permission")
            ? "Skipped: Tirion requested interactive permission"
            : `Tirion failed (${sessionResult.status})`,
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
