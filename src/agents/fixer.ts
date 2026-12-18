import type { FixPlan } from "./planner.js";

/**
 * Fixer agent interface: hands a fix plan to Tirion (external coding-agent CLI).
 *
 * Real Tirion execution requirements (not yet wired):
 * - Provider login / active authentication for the Tirion CLI
 * - Outbound network access to the model provider endpoint
 * - Isolated git repo worktree checked out to `plan.branchName`
 * - Unstripped credentials in the subagent environment (do NOT set `inheritEnv: false`
 *   without explicitly forwarding the required provider/auth env vars or login session)
 */
export interface TirionLaunchRequirements {
  readonly providerLoginRequired: true;
  readonly networkRequired: true;
  readonly isolatedWorktreePath: string;
  readonly preserveCredentials: true;
}

export interface FixerInput {
  readonly plan: FixPlan;
  readonly requirements: TirionLaunchRequirements;
}

export interface FixerResult {
  readonly issueKey: string;
  readonly branchName: string;
  readonly changedFiles: readonly string[];
  readonly commitSha?: string;
  readonly summary: string;
}

export interface FixerAgent {
  readonly role: "fixer";
  applyFix(input: FixerInput): Promise<FixerResult>;
}

