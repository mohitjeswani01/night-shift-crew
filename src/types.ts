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
  readonly jobId: string;
  readonly issueKey: string;
  readonly step: JobStep;
  readonly status: StepLogStatus;
  readonly runId?: string;
  readonly checkpointId?: string;
  readonly detail?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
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
  readonly discordWebhookUrl?: string;
  readonly tirionCommand: string;
  readonly tirionProvider: string;
  readonly tirionModel: string;
  readonly dryRun: boolean;
}
