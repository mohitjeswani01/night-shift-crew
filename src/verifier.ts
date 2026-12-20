import type {
  QualityGateCondition,
  QualityGateStatus,
  VerificationInput,
  VerificationResult,
  VerifierAgent
} from "./agents/verifier.js";
import type { FixerIssueInput, FixerResult } from "./agents/fixer.js";
import { execCommand, runGit, type CommandRunner } from "./exec.js";
import {
  HttpApiError,
  fetchJsonWithRetry,
  type HttpFetch,
  type SleepFn
} from "./http.js";
import type { JsonlStepLogger } from "./logger.js";

const GITHUB_API_BASE = "https://api.github.com";
const SONAR_API_BASE = "https://sonarcloud.io";

export interface GitHubPrRef {
  readonly prNumber: number;
  readonly prUrl: string;
}

export interface SonarVerifierOptions {
  readonly targetRepo: string;
  readonly targetBaseBranch: string;
  readonly sonarProjectKey: string;
  readonly sonarToken: string;
  readonly githubToken: string;
  readonly githubBaseUrl?: string;
  readonly sonarBaseUrl?: string;
  readonly gatePollIntervalMs?: number;
  readonly gateTimeoutMs?: number;
  readonly fetchFn?: HttpFetch;
  readonly runCommand?: CommandRunner;
  readonly sleep?: SleepFn;
  readonly clock?: () => number;
  readonly logger?: JsonlStepLogger;
}

interface GitHubPrResponse {
  readonly number: number;
  readonly html_url: string;
}

interface SonarGateConditionRaw {
  readonly metricKey?: string;
  readonly status?: string;
  readonly actualValue?: string;
  readonly errorThreshold?: string;
}

interface SonarProjectStatusResponse {
  readonly projectStatus?: {
    readonly status?: string;
    readonly conditions?: readonly SonarGateConditionRaw[];
  };
}

const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function mapConditions(
  raw: readonly SonarGateConditionRaw[] | undefined
): QualityGateCondition[] {
  return (raw ?? []).map((item) => ({
    metricKey: item.metricKey ?? "unknown",
    status: item.status ?? "UNKNOWN",
    ...(item.actualValue !== undefined ? { actualValue: item.actualValue } : {}),
    ...(item.errorThreshold !== undefined
      ? { errorThreshold: item.errorThreshold }
      : {})
  }));
}

function normalizeGateStatus(raw: string | undefined): QualityGateStatus {
  if (raw === "OK" || raw === "ERROR" || raw === "WARN" || raw === "NONE") {
    return raw;
  }
  return "NONE";
}

function formatFailingConditions(
  conditions: readonly QualityGateCondition[]
): string {
  const failing = conditions.filter((c) => c.status !== "OK");
  const list = failing.length > 0 ? failing : conditions;
  if (list.length === 0) {
    return "Quality gate failed with no detailed conditions.";
  }
  return list
    .map(
      (c) =>
        `- ${c.metricKey}: status=${c.status}${c.actualValue !== undefined ? ` actual=${c.actualValue}` : ""}${c.errorThreshold !== undefined ? ` threshold=${c.errorThreshold}` : ""}`
    )
    .join("\n");
}

function buildPrBody(
  issue: FixerIssueInput,
  fix: FixerResult
): string {
  return [
    `Automated Tech Debt Night Crew fix for SonarQube issue \`${issue.issueKey}\` (\`${issue.rule}\`).`,
    "",
    `- **File**: \`${issue.filePath}\`${issue.line !== undefined ? ` (line ${String(issue.line)})` : ""}`,
    `- **Changed files**: ${fix.changedFiles.map((f) => `\`${f}\``).join(", ")}`,
    `- **Diff lines**: ${String(fix.diffLines)}`,
    `- **Summary**: ${fix.summary}`,
    "",
    "_Opened automatically; requires human review and merge._"
  ].join("\n");
}

async function commitAndPushWorktree(
  worktreePath: string,
  branchName: string,
  commitMessage: string,
  runCommand: CommandRunner
): Promise<void> {
  const status = await runGit(runCommand, worktreePath, ["status", "--porcelain"]);
  if (status.stdout.trim().length > 0) {
    await runGit(runCommand, worktreePath, ["add", "-A"]);
    await runGit(runCommand, worktreePath, ["commit", "-m", commitMessage]);
  }
  await runGit(runCommand, worktreePath, [
    "push",
    "-u",
    "origin",
    branchName,
    "--force-with-lease"
  ]);
}

function logStep(
  logger: JsonlStepLogger | undefined,
  issue: FixerIssueInput,
  step: "verified" | "pr_opened",
  status: "started" | "completed" | "failed",
  detail?: string,
  metadata?: Readonly<Record<string, unknown>>
): void {
  logger?.logStep({
    jobId: issue.jobId,
    issueKey: issue.issueKey,
    step,
    status,
    ...(detail !== undefined ? { detail } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  });
}

/**
 * Create a VerifierAgent that pushes the fix branch, idempotently opens a
 * `night-shift`-labelled PR, polls SonarQube's PR quality gate, retries once
 * via Tirion on gate failure, and never merges.
 */
export function createSonarVerifier(
  options: SonarVerifierOptions
): VerifierAgent {
  const githubBase = (options.githubBaseUrl ?? GITHUB_API_BASE).replace(
    /\/+$/,
    ""
  );
  const sonarBase = (options.sonarBaseUrl ?? SONAR_API_BASE).replace(
    /\/+$/,
    ""
  );
  const runCommand = options.runCommand ?? execCommand;
  const sleep = options.sleep ?? defaultSleep;
  const clock = options.clock ?? (() => Date.now());
  const pollIntervalMs = options.gatePollIntervalMs ?? 10_000;
  const gateTimeoutMs = options.gateTimeoutMs ?? 300_000;

  const githubHeaders: Record<string, string> = {
    Authorization: `Bearer ${options.githubToken}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "night-shift-crew"
  };

  const sonarHeaders: Record<string, string> = {
    Authorization: `Bearer ${options.sonarToken}`,
    Accept: "application/json"
  };

  const fetchOpts = {
    ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    sleep
  };

  async function githubJson<T>(
    path: string,
    init: RequestInit = {}
  ): Promise<T> {
    return fetchJsonWithRetry<T>(
      `${githubBase}${path}`,
      { ...init, headers: githubHeaders },
      fetchOpts
    );
  }

  async function ensurePullRequest(
    issue: FixerIssueInput,
    fix: FixerResult
  ): Promise<GitHubPrRef> {
    const owner = options.targetRepo.split("/")[0] ?? "";
    const existingParams = new URLSearchParams({
      head: `${owner}:${fix.branchName}`,
      state: "open"
    });
    const existing = await githubJson<GitHubPrResponse[]>(
      `/repos/${options.targetRepo}/pulls?${existingParams.toString()}`
    );
    const first = existing[0];
    if (first !== undefined) {
      return { prNumber: first.number, prUrl: first.html_url };
    }

    const created = await githubJson<GitHubPrResponse>(
      `/repos/${options.targetRepo}/pulls`,
      {
        method: "POST",
        body: JSON.stringify({
          title: `fix(sonar): ${issue.issueKey} (${issue.rule})`,
          head: fix.branchName,
          base: options.targetBaseBranch,
          body: buildPrBody(issue, fix)
        })
      }
    );

    await githubJson<unknown>(
      `/repos/${options.targetRepo}/issues/${String(created.number)}/labels`,
      {
        method: "POST",
        body: JSON.stringify({ labels: ["night-shift"] })
      }
    );

    return { prNumber: created.number, prUrl: created.html_url };
  }

  async function commentOnPr(prNumber: number, body: string): Promise<void> {
    await githubJson<unknown>(
      `/repos/${options.targetRepo}/issues/${String(prNumber)}/comments`,
      {
        method: "POST",
        body: JSON.stringify({ body })
      }
    );
  }

  async function closePr(prNumber: number): Promise<void> {
    await githubJson<unknown>(
      `/repos/${options.targetRepo}/pulls/${String(prNumber)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ state: "closed" })
      }
    );
  }

  async function pollQualityGate(prNumber: number): Promise<{
    gateStatus: QualityGateStatus;
    conditions: QualityGateCondition[];
  }> {
    const deadline = clock() + gateTimeoutMs;
    const params = new URLSearchParams({
      projectKey: options.sonarProjectKey,
      pullRequest: String(prNumber)
    });
    const url = `${sonarBase}/api/qualitygates/project_status?${params.toString()}`;

    for (;;) {
      try {
        const res = await fetchJsonWithRetry<SonarProjectStatusResponse>(
          url,
          { headers: sonarHeaders },
          fetchOpts
        );
        const status = normalizeGateStatus(res.projectStatus?.status);
        const conditions = mapConditions(res.projectStatus?.conditions);
        if (status === "OK" || status === "ERROR" || status === "WARN") {
          return { gateStatus: status, conditions };
        }
      } catch (error) {
        if (!(error instanceof HttpApiError) || error.status !== 404) {
          throw error;
        }
      }

      if (clock() >= deadline) {
        return { gateStatus: "TIMEOUT", conditions: [] };
      }
      await sleep(pollIntervalMs);
    }
  }

  return {
    role: "verifier",

    async verify(input: VerificationInput): Promise<VerificationResult> {
      const { issue, fix, fixer } = input;
      logStep(options.logger, issue, "pr_opened", "started", fix.branchName);

      await commitAndPushWorktree(
        fix.worktreePath,
        fix.branchName,
        `fix(sonar): resolve ${issue.issueKey} (${issue.rule})`,
        runCommand
      );

      const pr = await ensurePullRequest(issue, fix);
      logStep(options.logger, issue, "pr_opened", "completed", pr.prUrl, {
        prNumber: pr.prNumber,
        prUrl: pr.prUrl
      });

      logStep(options.logger, issue, "verified", "started", pr.prUrl);
      let gate = await pollQualityGate(pr.prNumber);
      let retried = false;

      if (gate.gateStatus === "ERROR" || gate.gateStatus === "WARN") {
        retried = true;
        const feedback = formatFailingConditions(gate.conditions);
        const retryFix = await fixer.applyFix({
          ...issue,
          retryFeedback: feedback
        });
        if (retryFix.status === "fixed") {
          await commitAndPushWorktree(
            retryFix.worktreePath,
            retryFix.branchName,
            `fix(sonar): retry ${issue.issueKey} after quality gate feedback`,
            runCommand
          );
          gate = await pollQualityGate(pr.prNumber);
        } else {
          const reason = retryFix.reason ?? `retry_${retryFix.status}`;
          await commentOnPr(
            pr.prNumber,
            `SonarQube quality gate failed (${gate.gateStatus}). Retry attempt failed (${reason}); closing PR.\n\n${feedback}`
          );
          await closePr(pr.prNumber);
          logStep(options.logger, issue, "verified", "failed", reason, {
            prNumber: pr.prNumber
          });
          return {
            status: "failed",
            issueKey: issue.issueKey,
            branchName: fix.branchName,
            prNumber: pr.prNumber,
            prUrl: pr.prUrl,
            gateStatus: gate.gateStatus,
            conditions: gate.conditions,
            retried,
            reason
          };
        }
      }

      if (gate.gateStatus === "OK") {
        await commentOnPr(
          pr.prNumber,
          `SonarQube quality gate **OK**${retried ? " (after 1 retry)" : ""}. Ready for human review.`
        );
        logStep(options.logger, issue, "verified", "completed", pr.prUrl, {
          prNumber: pr.prNumber,
          retried
        });
        return {
          status: "passed",
          issueKey: issue.issueKey,
          branchName: fix.branchName,
          prNumber: pr.prNumber,
          prUrl: pr.prUrl,
          gateStatus: gate.gateStatus,
          conditions: gate.conditions,
          retried
        };
      }

      const failDetails = formatFailingConditions(gate.conditions);
      const reason =
        gate.gateStatus === "TIMEOUT"
          ? "quality_gate_timeout"
          : `quality_gate_${gate.gateStatus.toLowerCase()}`;
      await commentOnPr(
        pr.prNumber,
        `SonarQube quality gate did not pass (${gate.gateStatus})${retried ? " after retry" : ""}; closing PR.\n\n${failDetails}`
      );
      await closePr(pr.prNumber);
      logStep(options.logger, issue, "verified", "failed", reason, {
        prNumber: pr.prNumber,
        retried
      });

      return {
        status: "failed",
        issueKey: issue.issueKey,
        branchName: fix.branchName,
        prNumber: pr.prNumber,
        prUrl: pr.prUrl,
        gateStatus: gate.gateStatus,
        conditions: gate.conditions,
        retried,
        reason
      };
    }
  };
}

