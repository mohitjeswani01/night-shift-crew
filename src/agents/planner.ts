import type { SonarIssueCandidate } from "./scout.js";

/**
 * Planner agent interface: turns a discovered SonarQube issue into an isolated fix plan.
 * Typed stub only — no LLM or heuristic planning logic yet.
 */
export interface FixPlan {
  readonly issueKey: string;
  readonly branchName: string;
  readonly targetFiles: readonly string[];
  readonly summary: string;
  readonly acceptanceChecks: readonly string[];
}

export interface PlannerInput {
  readonly issue: SonarIssueCandidate;
  readonly baseBranch: string;
}

export interface PlannerAgent {
  readonly role: "planner";
  plan(input: PlannerInput): Promise<FixPlan>;
}

