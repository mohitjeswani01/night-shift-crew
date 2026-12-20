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
  type JobMetadata,
  type JobStep
} from "./types.js";

export interface WorkflowStepContext {
  readonly jobId: string;
  readonly issueKey: string;
  readonly branchName: string;
  readonly initialInput: JsonObject;
  readonly completedStepOutputs: Partial<Record<JobStep, JsonObject>>;
}

export type StepHandler = (
  input: JsonObject,
  context?: WorkflowStepContext
) => Promise<JsonObject> | JsonObject;

export type CrewStepHandlers = Readonly<Record<JobStep, StepHandler>>;

export interface CrewRunnerOptions {
  readonly stateDir: string;
  readonly logger: JsonlStepLogger;
  readonly handlers?: CrewStepHandlers;
  readonly clock?: () => number;
}

export interface RunOrResumeJobInput extends CreateJobInput {
  readonly initialInput?: JsonObject;
}

export interface IncompleteJobRun {
  readonly metadata: JobMetadata;
  readonly state: DerivedJobState;
  readonly initialInput: JsonObject;
  readonly stepOutputs: Partial<Record<JobStep, JsonObject>>;
  readonly record: WorkflowRunRecord;
}

export interface JobExecutionResult {
  readonly state: DerivedJobState;
  readonly run: AgentWorkflowRunOutput;
  readonly resumed: boolean;
  readonly alreadyCompleted: boolean;
  readonly stepOutputs: Partial<Record<JobStep, JsonObject>>;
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

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapStepOutput(value: unknown): JsonObject | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  if (
    typeof value.name === "string" &&
    typeof value.ok === "boolean" &&
    isJsonObject(value.content)
  ) {
    return value.content;
  }
  return value;
}

function extractCompletedStepOutputs(
  record: WorkflowRunRecord | undefined
): Partial<Record<JobStep, JsonObject>> {
  const outputs: Partial<Record<JobStep, JsonObject>> = {};
  if (record === undefined) {
    return outputs;
  }

  for (const stepResult of record.run.steps) {
    const unwrapped = unwrapStepOutput(stepResult.output);
    if (isValidJobStep(stepResult.nodeId) && unwrapped !== undefined) {
      outputs[stepResult.nodeId] = unwrapped;
    }
  }

  const latestCheckpoint = record.run.checkpoints.at(-1);
  const rawNodes = latestCheckpoint?.state.nodes;
  if (isJsonObject(rawNodes)) {
    for (const step of JOB_STEPS) {
      if (outputs[step] === undefined) {
        const unwrapped = unwrapStepOutput(rawNodes[step]);
        if (unwrapped !== undefined) {
          outputs[step] = unwrapped;
        }
      }
    }
  }

  return outputs;
}

function wrapHandlersWithContext(
  baseHandlers: CrewStepHandlers,
  contextByJob: Map<
    string,
    {
      initialInput: JsonObject;
      outputs: Partial<Record<JobStep, JsonObject>>;
    }
  >
): CrewStepHandlers {
  const wrapped = {} as Record<JobStep, StepHandler>;
  for (const step of JOB_STEPS) {
    wrapped[step] = async (input) => {
      const jobId = typeof input.jobId === "string" ? input.jobId : "";
      const issueKey = typeof input.issueKey === "string" ? input.issueKey : "";
      const branchName =
        typeof input.branchName === "string" ? input.branchName : "";
      const state = contextByJob.get(jobId);
      const stepContext: WorkflowStepContext = {
        jobId,
        issueKey,
        branchName,
        initialInput: state?.initialInput ?? {},
        completedStepOutputs: { ...(state?.outputs ?? {}) }
      };
      const result = await baseHandlers[step](input, stepContext);
      if (state !== undefined) {
        state.outputs[step] = result;
      }
      return result;
    };
  }
  return wrapped;
}

export interface CrewWorkflowRunner {
  readonly store: FileWorkflowRunStore;
  readonly jobStore: JobStore;
  readonly workflow: OmegaWorkflow;
  runOrResumeJob(input: RunOrResumeJobInput): Promise<JobExecutionResult>;
  listIncompleteRuns(): Promise<IncompleteJobRun[]>;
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
  const clock = options.clock ?? (() => Date.now());
  const contextByJob = new Map<
    string,
    {
      initialInput: JsonObject;
      outputs: Partial<Record<JobStep, JsonObject>>;
    }
  >();
  const workflow = buildNightCrewWorkflow(
    wrapHandlersWithContext(
      options.handlers ?? createDefaultStepHandlers(),
      contextByJob
    )
  );

  function createEventHandler(
    jobId: string,
    issueKey: string
  ): (event: AgentWorkflowStreamEvent) => void {
    const stepStartedAt = new Map<string, number>();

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
        stepStartedAt.set(event.nodeId, clock());
        options.logger.logStep({
          jobId,
          issueKey,
          step: event.nodeId,
          status: "started",
          runId: event.workflowRunId
        });
      } else if (event.kind === "workflow.step.finished") {
        const started = stepStartedAt.get(event.nodeId);
        const durationMs =
          started !== undefined ? Math.max(0, clock() - started) : undefined;
        options.logger.logStep({
          jobId,
          issueKey,
          step: event.nodeId,
          status: "completed",
          runId: event.workflowRunId,
          ...(durationMs !== undefined ? { durationMs } : {})
        });
      } else if (event.kind === "workflow.step.failed") {
        const started = stepStartedAt.get(event.nodeId);
        const durationMs =
          started !== undefined ? Math.max(0, clock() - started) : undefined;
        options.logger.logStep({
          jobId,
          issueKey,
          step: event.nodeId,
          status: "failed",
          runId: event.workflowRunId,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(event.error !== undefined ? { detail: event.error } : {})
        });
      }
    };
  }

  async function runOrResumeJob(
    input: RunOrResumeJobInput
  ): Promise<JobExecutionResult> {
    const metadata = jobStore.upsert(input);
    const existingRuns = await store.listByThread(metadata.threadId, {
      limit: 1
    });
    const head = existingRuns[0];
    const existingOutputs = extractCompletedStepOutputs(head);

    if (head?.status === "succeeded") {
      return {
        state: jobStore.deriveState(metadata.jobId, head),
        run: head.run,
        resumed: false,
        alreadyCompleted: true,
        stepOutputs: existingOutputs
      };
    }

    const storedInput = isJsonObject(head?.input.input)
      ? head.input.input
      : undefined;
    const workflowInput: JsonObject = {
      ...(storedInput ?? {}),
      ...(input.initialInput ?? {}),
      jobId: metadata.jobId,
      issueKey: metadata.issueKey,
      branchName: metadata.branchName
    };

    const jobContext = {
      initialInput: workflowInput,
      outputs: { ...existingOutputs }
    };
    contextByJob.set(metadata.jobId, jobContext);

    const onEvent = createEventHandler(metadata.jobId, metadata.issueKey);
    let run: AgentWorkflowRunOutput;
    let resumed: boolean;

    try {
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
    } finally {
      contextByJob.delete(metadata.jobId);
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
      alreadyCompleted: false,
      stepOutputs: {
        ...extractCompletedStepOutputs(updatedRecord),
        ...jobContext.outputs
      }
    };
  }

  async function listIncompleteRuns(): Promise<IncompleteJobRun[]> {
    const incomplete: IncompleteJobRun[] = [];
    const jobs = jobStore.list();
    for (const metadata of jobs) {
      const head = (
        await store.listByThread(metadata.threadId, { limit: 1 })
      )[0];
      if (head === undefined || head.status === "succeeded") {
        continue;
      }
      const storedInput = isJsonObject(head.input.input)
        ? head.input.input
        : {};
      incomplete.push({
        metadata,
        state: jobStore.deriveState(metadata.jobId, head),
        initialInput: storedInput,
        stepOutputs: extractCompletedStepOutputs(head),
        record: head
      });
    }
    return incomplete;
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
    listIncompleteRuns,
    getJobState
  };
}

