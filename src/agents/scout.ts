export type SonarIssueType =
  | "CODE_SMELL"
  | "BUG"
  | "VULNERABILITY"
  | "SECURITY_HOTSPOT";

export type SonarSeverity =
  | "INFO"
  | "MINOR"
  | "MAJOR"
  | "CRITICAL"
  | "BLOCKER";

/**
 * Candidate issue discovered from SonarQube Cloud.
 */
export interface SonarIssueCandidate {
  readonly issueKey: string;
  readonly rule: string;
  readonly type: SonarIssueType;
  readonly severity: SonarSeverity;
  readonly component: string;
  readonly filePath: string;
  readonly line?: number;
  readonly effort?: string;
  readonly message: string;
  readonly multiFileFlow: boolean;
}

export interface ScoutQuery {
  readonly projectKey: string;
  readonly organization: string;
  readonly maxIssues: number;
}

export interface ScoutResult {
  readonly issues: readonly SonarIssueCandidate[];
  readonly totalFetched: number;
  readonly skippedInLedger: number;
  readonly scannedAt: string;
}

export interface ScoutAgent {
  readonly role: "scout";
  discover(query: ScoutQuery): Promise<ScoutResult>;
  fetchIssueByKey(issueKey: string): Promise<SonarIssueCandidate>;
  fetchRuleDescription(ruleKey: string): Promise<string | undefined>;
}
