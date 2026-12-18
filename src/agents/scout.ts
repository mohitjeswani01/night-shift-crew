/**
 * Scout agent interface: discovers candidate SonarQube issues for overnight remediation.
 * Typed stub only — live SonarQube fetching will be wired in a later step.
 */
export interface SonarIssueCandidate {
  readonly issueKey: string;
  readonly rule: string;
  readonly severity: "INFO" | "MINOR" | "MAJOR" | "CRITICAL" | "BLOCKER";
  readonly component: string;
  readonly line?: number;
  readonly message: string;
}

export interface ScoutQuery {
  readonly projectKey: string;
  readonly organization: string;
  readonly maxIssues: number;
}

export interface ScoutResult {
  readonly issues: readonly SonarIssueCandidate[];
  readonly scannedAt: string;
}

export interface ScoutAgent {
  readonly role: "scout";
  discover(query: ScoutQuery): Promise<ScoutResult>;
}

