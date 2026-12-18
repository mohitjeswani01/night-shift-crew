import type { AgentWorkflowRunStatus } from "@future-agi/omega-core";
import {
  JOB_STEPS,
  type DerivedJobState,
  type JobMetadata,
  type JobStatus,
  type JobStep
} from "./types.js";

export class InvalidStepTransitionError extends Error {
  readonly fromStep: JobStep | null;
  readonly toStep: JobStep;

  constructor(fromStep: JobStep | null, toStep: JobStep) {
    super(
      `Invalid job step transition from ${fromStep ?? "<initial>"} to ${toStep}`
    );
    this.name = "InvalidStepTransitionError";
    this.fromStep = fromStep;
    this.toStep = toStep;
  }
}

export function isValidJobStep(value: unknown): value is JobStep {
  return (
    typeof value === "string" &&
    (JOB_STEPS as readonly string[]).includes(value)
  );
}

export function getNextStep(current: JobStep | null): JobStep | null {
  if (current === null) {
    return JOB_STEPS[0];
  }
  const index = JOB_STEPS.indexOf(current);
  if (index === -1 || index >= JOB_STEPS.length - 1) {
    return null;
  }
  return JOB_STEPS[index + 1] ?? null;
}

export function canTransition(from: JobStep | null, to: JobStep): boolean {
  return getNextStep(from) === to;
}

export function assertTransition(from: JobStep | null, to: JobStep): void {
  if (!canTransition(from, to)) {
    throw new InvalidStepTransitionError(from, to);
  }
}

/**
 * Derive job step progress strictly from Omega's checkpoint completedNodeIds
 * and workflow run status so step state is never duplicated on disk.
 */
export function deriveJobProgress(
  completedNodeIds: readonly string[],
  runStatus?: AgentWorkflowRunStatus
): Omit<DerivedJobState, "metadata"> {
  const completedSet = new Set(completedNodeIds);
  const completedSteps: JobStep[] = [];

  for (const step of JOB_STEPS) {
    if (!completedSet.has(step)) {
      break;
    }
    completedSteps.push(step);
  }

  const currentStep = completedSteps.at(-1) ?? null;
  const nextStep = getNextStep(currentStep);

  let status: JobStatus;
  if (runStatus === "failed" || runStatus === "refused") {
    status = "failed";
  } else if (nextStep === null) {
    status = "completed";
  } else if (completedSteps.length > 0 || runStatus === "waiting") {
    status = "in_progress";
  } else {
    status = "pending";
  }

  return {
    currentStep,
    nextStep,
    completedSteps,
    status
  };
}

export function buildDerivedJobState(
  metadata: JobMetadata,
  completedNodeIds: readonly string[],
  runStatus?: AgentWorkflowRunStatus
): DerivedJobState {
  return {
    metadata,
    ...deriveJobProgress(completedNodeIds, runStatus)
  };
}

