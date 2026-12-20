import type { FixerAgent, FixerIssueInput, FixerResult } from "./fixer.js";

export type QualityGateStatus = "OK" | "ERROR" | "WARN" | "NONE" | "TIMEOUT";

export interface QualityGateCondition {
  readonly metricKey: string;
  readonly status: string;
  readonly actualValue?: string;
  readonly errorThreshold?: string;
}

export interface VerificationInput {
  readonly issue: FixerIssueInput;
  readonly fix: FixerResult;
  readonly fixer: FixerAgent;
  readonly retryCount?: number;
  readonly onRetryStart?: () => Promise<void> | void;
}

export interface VerificationResult {
  readonly status: "passed" | "failed";
  readonly issueKey: string;
  readonly branchName: string;
  readonly prNumber?: number;
  readonly prUrl?: string;
  readonly gateStatus: QualityGateStatus;
  readonly conditions: readonly QualityGateCondition[];
  readonly retried: boolean;
  readonly reason?: string;
}

export interface VerifierAgent {
  readonly role: "verifier";
  verify(input: VerificationInput): Promise<VerificationResult>;
}
