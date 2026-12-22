import type { FixerIssueInput, FixerResult } from "./fixer.js";

export type ReviewVerdict = "approve" | "reject";
export type BehaviorRisk = "low" | "medium" | "high";

export interface ReviewDecision {
  readonly verdict: ReviewVerdict;
  readonly scopeOk: boolean;
  readonly behaviorRisk: BehaviorRisk;
  readonly reasons: readonly string[];
  readonly source: "hard_check" | "llm";
  readonly reviewedAt: string;
}

export interface ReviewInput {
  readonly issue: FixerIssueInput;
  readonly fix: FixerResult;
  readonly diffText: string;
}

export interface ReviewerAgent {
  readonly role: "reviewer";
  review(input: ReviewInput): Promise<ReviewDecision>;
}

