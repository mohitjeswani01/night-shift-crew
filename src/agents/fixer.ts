import type { FixPlan } from "./planner.js";

/**
 * Requirements for invoking Tirion headlessly against an isolated worktree:
 * - Active provider login / credentials in the worker environment (inheritEnv: true)
 * - Outbound network access to the model provider endpoint
 * - Isolated git worktree checked out to `nightshift/fix-<issueKey>`
 */
export interface TirionLaunchRequirements {
  readonly providerLoginRequired: true;
  readonly networkRequired: true;
  readonly isolatedWorktreePath: string;
  readonly preserveCredentials: true;
}

export interface FixerIssueInput {
  readonly jobId: string;
  readonly runId?: string;
  readonly issueKey: string;
  readonly rule: string;
  readonly message: string;
  readonly filePath: string;
  readonly line?: number;
  readonly ruleDescription?: string;
  readonly retryFeedback?: string;
}

export interface FixerInput {
  readonly plan: FixPlan;
  readonly requirements: TirionLaunchRequirements;
}

export type FixerOutcomeStatus = "fixed" | "rejected" | "failed";

export interface FixerResult {
  readonly status: FixerOutcomeStatus;
  readonly issueKey: string;
  readonly branchName: string;
  readonly worktreePath: string;
  readonly changedFiles: readonly string[];
  readonly diffLines: number;
  readonly summary: string;
  readonly reason?: string;
  readonly sessionId?: string;
  readonly testOutput?: string;
}

export interface FixerAgent {
  readonly role: "fixer";
  applyFix(input: FixerIssueInput): Promise<FixerResult>;
}
