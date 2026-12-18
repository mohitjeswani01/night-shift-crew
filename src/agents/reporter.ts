import type { VerificationResult } from "./verifier.js";

/**
 * Reporter agent interface: opens PR metadata / publishes the overnight summary report.
 * Typed stub only.
 */
export interface PrOpenResult {
  readonly issueKey: string;
  readonly branchName: string;
  readonly prUrl: string;
  readonly prNumber: number;
}

export interface ReportInput {
  readonly verification: VerificationResult;
  readonly pr: PrOpenResult;
}

export interface ReportResult {
  readonly issueKey: string;
  readonly reportedAt: string;
  readonly summary: string;
}

export interface ReporterAgent {
  readonly role: "reporter";
  report(input: ReportInput): Promise<ReportResult>;
}

