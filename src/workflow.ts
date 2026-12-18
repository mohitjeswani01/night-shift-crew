import { join } from "node:path";
import {
  FileWorkflowRunStore,
  continueWorkflowRunRecord,
  createWorkflowCheckpointer,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowRunCheckpoint,
  workflowRunCheckpointsThrough,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type OmegaWorkflow,
  type WorkflowRunRecord
} from "@future-agi/omega-core";
import { createOmega, tool } from "@future-agi/omega-sdk";
import { JobStore, type CreateJobInput } from "./job-store.js";
import type { JsonlStepLogger } from "./logger.js";
import { isValidJobStep } from "./state-machine.js";
import {
  JOB_STEPS,
  type DerivedJobState,
  type JobStep
} from "./types.js";

export type StepHandler = (
  input: JsonObject
) => Promise<JsonObject> | JsonObject;

export type CrewStepHandlers = Readonly<Record<JobStep, StepHandler>>;

export interface CrewRunnerOptions {
  readonly stateDir: string;
  readonly logger: JsonlStepLogger;
  readonly handlers?: CrewStepHandlers;
}

export interface JobExecutionResult {
  readonly state: DerivedJobState;
  readonly run: AgentWorkflowRunOutput;
  readonly resumed: boolean;
  readonly alreadyCompleted: boolean;
}

export function createDefaultStepHandlers(): CrewStepHandlers {
  return {
    discovered: (input) => ({ step: "discovered", ...input }),
    planned: (input) => ({ step: "planned", ...input }),
    fixed: (input) => ({ step: "fixed", ...input }),
    verified: (input) => ({ step: "verified", ...input }),
    pr_opened: (input) => ({ step: "pr_opened", ...input }),
    reported: (input) => ({ step: "reported", ...input })
  };
}

export function buildNightCrewWorkflow(handlers: CrewStepHandlers): OmegaWorkflow {
  const steps = JOB_STEPS.map((step) => {
    const stepTool = tool({
      name: step,
      description: `Execute the ${step} stage for a remediation job.`,
      inputSchema: {
        jobId: "string",
        issueKey: "string",
        branchName: "string"
      },
      annotations: {
        idempotent: true
      },
      execute: (input) => handlers[step](input)
    });

    return toolStep(step, stepTool, {
      arguments: {
        jobId: "{{input.jobId}}",
        issueKey: "{{input.issueKey}}",
        branchName: "{{input.branchName}}"
      }
    });
  });

  return defineWorkflow({
    id: "tech-debt-night-crew",
    name: "Tech Debt Night Crew",
    steps: [
      inputStep(),
      ...steps,
      outputStep("final", { inputFrom: "nodes.reported.content" })
    ]
  });
}

function isInterruptedRun(record: WorkflowRunRecord): boolean {
  return (
    record.status === "failed" &&
    typeof record.metadata?.workflowCheckpointRunning === "string"
  );
}

export interface CrewWorkflowRunner {
  readonly store: FileWorkflowRunStore;
  readonly jobStore: JobStore;
  readonly workflow: OmegaWorkflow;
  runOrResumeJob(input: CreateJobInput): Promise<JobExecutionResult>;
  getJobState(jobId: string): Promise<DerivedJobState>;
}

export function createCrewWorkflowRunner(
  options: CrewRunnerOptions
): CrewWorkflowRunner {
  const store = new FileWorkflowRunStore(
    join(options.stateDir, "workflow-runs.json")
  );
  const checkpointer = createWorkflowCheckpointer({
    store,
    durability: "sync"
  });
  const jobStore = new JobStore(options.stateDir);
  const app = createOmega();
  const workflow = buildNightCrewWorkflow(
    options.handlers ?? createDefaultStepHandlers()
  );

  function createEventHandler(
    jobId: string,
    issueKey: string
  ): (event: AgentWorkflowStreamEvent) => void {
    return (event) => {
      if (event.kind === "workflow.checkpointed" && event.checkpoint) {
        jobStore.updatePointers(jobId, {
          runId: event.workflowRunId,
          checkpointId: event.checkpoint.id
        });
        return;
      }

      if (!isValidJobStep(event.nodeId)) {
        return;
      }

      if (event.kind === "workflow.step.started") {
        options.logger.logStep({
          jobId,
          issueKey,
          step: event.nodeId,
          status: "started",
          runId: event.workflowRunId
        });
      } else if (event.kind === "workflow.step.finished") {
        options.logger.logStep({
          jobId,
          issueKey,
          step: event.nodeId,
          status: "completed",
          runId: event.workflowRunId
        });
      } else if (event.kind === "workflow.step.failed") {
        options.logger.logStep({
          jobId,
          issueKey,
          step: event.nodeId,
          status: "failed",
          runId: event.workflowRunId,
          ...(event.error !== undefined ? { detail: event.error } : {})
        });
      }
    };
  }

  async function runOrResumeJob(
    input: CreateJobInput
  ): Promise<JobExecutionResult> {
    const metadata = jobStore.upsert(input);
    const workflowInput: JsonObject = {
      jobId: metadata.jobId,
      issueKey: metadata.issueKey,
      branchName: metadata.branchName
    };

    const existingRuns = await store.listByThread(metadata.threadId, {
      limit: 1
    });
    const head = existingRuns[0];

    if (head?.status === "succeeded") {
      return {
        state: jobStore.deriveState(metadata.jobId, head),
        run: head.run,
        resumed: false,
        alreadyCompleted: true
      };
    }

    const onEvent = createEventHandler(metadata.jobId, metadata.issueKey);
    let run: AgentWorkflowRunOutput;
    let resumed: boolean;

    if (head !== undefined && head.status === "failed" && !isInterruptedRun(head)) {
      resumed = true;
      const checkpoint = workflowRunCheckpoint(head, "latest");
      const previousCheckpoints = workflowRunCheckpointsThrough(head, checkpoint);
      run = await app.resumeWorkflow(workflow, workflowInput, {
        checkpoint,
        previousSteps: head.run.steps,
        previousCheckpoints,
        runId: head.id,
        onEvent
      });
      await store.save(
        continueWorkflowRunRecord({
          record: head,
          workflow: workflow.workflow,
          input: { input: workflowInput },
          run,
          checkpointId: checkpoint.id,
          source: "night-shift-crew",
          metadata: { threadId: metadata.threadId }
        })
      );
    } else {
      resumed = head !== undefined;
      run = await app.runWorkflow(workflow, workflowInput, {
        threadId: metadata.threadId,
        checkpointer,
        onEvent
      });
    }

    const updatedRecord =
      (await store.listByThread(metadata.threadId, { limit: 1 }))[0] ?? head;
    const latestCheckpointId = updatedRecord?.run.checkpoints.at(-1)?.id;
    if (updatedRecord !== undefined) {
      jobStore.updatePointers(metadata.jobId, {
        runId: updatedRecord.id,
        ...(latestCheckpointId !== undefined
          ? { checkpointId: latestCheckpointId }
          : {})
      });
    }

    return {
      state: jobStore.deriveState(metadata.jobId, updatedRecord),
      run,
      resumed,
      alreadyCompleted: false
    };
  }

  async function getJobState(jobId: string): Promise<DerivedJobState> {
    const metadata = jobStore.get(jobId);
    if (!metadata) {
      throw new Error(`Unknown job: ${jobId}`);
    }
    const head = (await store.listByThread(metadata.threadId, { limit: 1 }))[0];
    return jobStore.deriveState(jobId, head);
  }

  return {
    store,
    jobStore,
    workflow,
    runOrResumeJob,
    getJobState
  };
}

