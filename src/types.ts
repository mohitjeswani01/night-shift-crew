import type { ReviewDecision } from "./agents/reviewer.js";

export const JOB_STEPS = [
  "discovered",
  "planned",
  "fixed",
  "verified",
  "pr_opened",
  "reported"
] as const;

export type JobStep = (typeof JOB_STEPS)[number];

export type JobStatus = "pending" | "in_progress" | "completed" | "failed";

/**
 * Thin metadata persisted in our local JobStore.
 * Step completion progress lives exclusively in Omega's FileWorkflowRunStore checkpoints.
 */
export interface JobMetadata {
  readonly jobId: string;
  readonly issueKey: string;
  readonly branchName: string;
  readonly threadId: string;
  readonly runId?: string;
  readonly checkpointId?: string;
  readonly retryCount?: number;
  readonly reviewDecision?: ReviewDecision;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Runtime view of a job whose step progress is derived from Omega's checkpoint store.
 */
export interface DerivedJobState {
  readonly metadata: JobMetadata;
  readonly currentStep: JobStep | null;
  readonly nextStep: JobStep | null;
  readonly completedSteps: readonly JobStep[];
  readonly status: JobStatus;
}

export type StepLogStatus = "started" | "completed" | "skipped" | "failed";

export interface RunLogEntry {
  readonly timestamp: string;
  readonly event?: string;
  readonly jobId: string;
  readonly issueKey: string;
  readonly step: JobStep;
  readonly status: StepLogStatus;
  readonly durationMs?: number;
  readonly runId?: string;
  readonly checkpointId?: string;
  readonly detail?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type CrewLogEventType =
  | "run.started"
  | "run.resumed"
  | "run.interrupted"
  | "run.halted"
  | "run.finished"
  | "run.stop_requested"
  | "run.stop_file_cleared"
  | "review.rejected"
  | "review.unavailable"
  | "run.lock.stale_taken_over"
  | "run.heartbeat"
  | "verifier.push_refused"
  | "scout.completed"
  | "planner.completed"
  | "planner.failed"
  | "job.completed"
  | "job.skipped_needs_permission"
  | "reporter.fallback"
  | "reporter.webhook_failed"
  | "error";

export interface CrewLogEvent {
  readonly timestamp: string;
  readonly event: CrewLogEventType;
  readonly runId: string;
  readonly [key: string]: unknown;
}

export interface CrewConfig {
  readonly stateDir: string;
  readonly runsDir: string;
  readonly workspacesDir: string;
  readonly targetRepo: string;
  readonly targetBaseBranch: string;
  readonly targetRepoDir: string;
  readonly targetTestCommand?: string;
  readonly sonarOrg: string;
  readonly sonarTargetProjectKey: string;
  readonly sonarToken?: string;
  readonly githubToken?: string;
  readonly maxJobsPerRun: number;
  readonly maxFilesPerFix: number;
  readonly maxDiffLines: number;
  readonly jobTimeoutMin: number;
  readonly cooldownSec: number;
  readonly runDurationHours: number;
  readonly idlePollSec: number;
  readonly heartbeatIntervalSec: number;
  readonly maxOpenNightshiftPrs: number;
  readonly maxConsecutiveFailures: number;
  readonly maxTirionCallsPerRun: number;
  readonly minFreeDiskMb: number;
  readonly discordWebhookUrl?: string;
  readonly tirionCommand: string;
  readonly tirionProvider: string;
  readonly tirionModel: string;
  readonly dryRun: boolean;
}
