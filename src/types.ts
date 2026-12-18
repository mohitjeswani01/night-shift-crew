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
  readonly maxJobsPerNight: number;
  readonly sonarProjectKey: string;
  readonly sonarOrganization: string;
  readonly repoWorktree: string;
  readonly dryRun: boolean;
}

