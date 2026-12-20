import type { SonarIssueCandidate } from "./scout.js";

export interface FixPlan {
  readonly issueKey: string;
  readonly branchName: string;
  readonly targetFiles: readonly string[];
  readonly summary: string;
  readonly acceptanceChecks: readonly string[];
}

export interface PlannedCandidate {
  readonly issue: SonarIssueCandidate;
  readonly reason: string;
  readonly riskScore: number;
  readonly estimatedEffortMin: number;
}

export interface SkippedCandidate {
  readonly issue: SonarIssueCandidate;
  readonly reason: string;
}

export interface PlannerBatchInput {
  readonly issues: readonly SonarIssueCandidate[];
}

export interface PlannerBatchResult {
  readonly approved: readonly PlannedCandidate[];
  readonly skipped: readonly SkippedCandidate[];
  readonly needsYou: readonly SkippedCandidate[];
}

export interface PlannerAgent {
  readonly role: "planner";
  planBatch(input: PlannerBatchInput): Promise<PlannerBatchResult>;
}
