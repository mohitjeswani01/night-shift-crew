import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "@future-agi/omega-core";
import { createProviderFromModel } from "@future-agi/omega-core";
import type { FixerAgent, FixerIssueInput, FixerResult } from "./agents/fixer.js";
import type { PlannerAgent, PlannedCandidate } from "./agents/planner.js";
import type { ReviewDecision, ReviewerAgent } from "./agents/reviewer.js";
import type { ScoutAgent, SonarIssueCandidate } from "./agents/scout.js";
import type { VerificationResult, VerifierAgent } from "./agents/verifier.js";
import { loadConfig, validateLiveConfig } from "./config.js";
import { execCommand, type CommandRunner } from "./exec.js";
import { createTirionFixer } from "./fixer.js";
import {
  HttpApiError,
  fetchJsonWithRetry,
  type HttpFetch,
  type SleepFn
} from "./http.js";
import {
  acquireRunnerLock,
  refreshRunnerLock,
  releaseRunnerLock,
  type AcquiredLock
} from "./lock.js";
import { JsonlStepLogger, type EventLogInput } from "./logger.js";
import { createOmegaPlanner } from "./planner.js";
import {
  formatPreflightReport,
  runPreflight,
  type PreflightOptions,
  type PreflightReport
} from "./preflight.js";
import { generateMorningReport } from "./reporter.js";
import {
  ReviewUnavailableError,
  createOmegaReviewer,
  readWorktreeDiff
} from "./reviewer.js";
import { loadRunFacts } from "./run-facts.js";
import { createSonarScout } from "./scout.js";
import { clearStopFile, hasStopFile } from "./stop.js";
import type { CrewConfig } from "./types.js";
import { createSonarVerifier } from "./verifier.js";
import {
  createCrewWorkflowRunner,
  type CrewStepHandlers,
  type CrewWorkflowRunner,
  type IncompleteJobRun
} from "./workflow.js";
import { branchNameForIssue, resetWorktree } from "./worktree.js";

const GITHUB_API_BASE = "https://api.github.com";

const FATAL_MODEL_PATTERN =
  /model_unavailable|model_deprecated|model_not_found|unknown model|not available/i;
const FATAL_AUTH_PATTERN =
  /unauthorized|authentication|invalid token|bad credentials|not logged in|login required/i;
const FATAL_QUOTA_PATTERN =
  /quota|insufficient_quota|billing|credit limit|rate limit/i;

export interface RunnerCliArgs {
  readonly maxJobs?: number;
  readonly durationHours?: number;
  readonly cooldownSec?: number;
}

export type HeartbeatState = "working" | "idle" | "cooldown";

export interface RunnerJobCounts {
  completed: number;
  failed: number;
  rejected: number;
  rejectedByReview: number;
  skippedNeedsPermission: number;
  halted: number;
}

export interface RunnerOutcomeSummary {
  readonly runId: string;
  readonly status: "finished" | "interrupted" | "halted";
  readonly stopReason: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly jobsAttempted: number;
  readonly resumedJobs: number;
  readonly tirionCalls: number;
  readonly counts: Readonly<RunnerJobCounts>;
  readonly logFilePath: string;
}

export interface OpenNightshiftPrsSummary {
  readonly openCount: number;
  readonly issueKeys: ReadonlySet<string>;
}

/**
 * Resolve Omega planner `vendor:model` spec from explicit override or environment keys.
 */
export function resolvePlannerModelSpec(
  env: NodeJS.ProcessEnv = process.env,
  explicitSpec?: string
): string {
  if (explicitSpec && explicitSpec.trim().length > 0) {
    return explicitSpec.trim();
  }
  const omegaModel = env.OMEGA_MODEL?.trim();
  if (omegaModel && omegaModel.length > 0) {
    return omegaModel;
  }
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) {
    return "google:gemini-2.5-flash";
  }
  if (env.ANTHROPIC_API_KEY) {
    return "anthropic:claude-sonnet-4-5";
  }
  return "openai:gpt-4o-mini";
}

export interface RunnerDependencies {
  readonly config?: CrewConfig;
  readonly logger?: JsonlStepLogger;
  readonly runId?: string;
  readonly clock?: () => number;
  readonly fetchFn?: HttpFetch;
  readonly runCommand?: CommandRunner;
  readonly sleep?: SleepFn;
  readonly preflightFn?: (opts: PreflightOptions) => Promise<PreflightReport>;
  readonly scout?: ScoutAgent;
  readonly planner?: PlannerAgent;
  readonly plannerModelSpec?: string;
  readonly reviewer?: ReviewerAgent;
  readonly reviewerModelSpec?: string;
  readonly readDiffFn?: (worktreePath: string) => Promise<string>;
  readonly fixer?: FixerAgent;
  readonly verifier?: VerifierAgent;
  readonly fetchOpenPrsFn?: () => Promise<OpenNightshiftPrsSummary>;
  readonly crewGitSha?: string;
  readonly onRunComplete?: (summary: RunnerOutcomeSummary) => Promise<void> | void;
  readonly registerSignals?: boolean;
}

class FatalCrewError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FatalCrewError";
    this.code = code;
  }
}

interface GitHubPullRaw {
  readonly number: number;
  readonly head?: { readonly ref?: string };
  readonly labels?: ReadonlyArray<{ readonly name?: string }>;
}

function parsePositiveNumberFlag(flag: string, raw: string | undefined): number {
  const num = Number(raw);
  if (raw === undefined || !Number.isFinite(num) || num <= 0) {
    throw new Error(`${flag} requires a positive number`);
  }
  return num;
}

function parseNonNegativeIntFlag(flag: string, raw: string | undefined): number {
  const num = Number(raw);
  if (raw === undefined || !Number.isInteger(num) || num < 0) {
    throw new Error(`${flag} requires a non-negative integer`);
  }
  return num;
}

/**
 * Parse CLI override flags for the night crew runner.
 */
export function parseRunnerArgs(argv: readonly string[]): RunnerCliArgs {
  let maxJobs: number | undefined;
  let durationHours: number | undefined;
  let cooldownSec: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      continue;
    }
    if (token === "--max-jobs") {
      maxJobs = parsePositiveNumberFlag("--max-jobs", argv[i + 1]);
      if (!Number.isInteger(maxJobs)) {
        throw new Error("--max-jobs requires an integer");
      }
      i += 1;
    } else if (token === "--duration-hours") {
      durationHours = parsePositiveNumberFlag("--duration-hours", argv[i + 1]);
      i += 1;
    } else if (token === "--cooldown-sec") {
      cooldownSec = parseNonNegativeIntFlag("--cooldown-sec", argv[i + 1]);
      i += 1;
    } else {
      throw new Error(`Unknown runner option: ${token ?? ""}`);
    }
  }

  return {
    ...(maxJobs !== undefined ? { maxJobs } : {}),
    ...(durationHours !== undefined ? { durationHours } : {}),
    ...(cooldownSec !== undefined ? { cooldownSec } : {})
  };
}

/**
 * Merge CLI overrides on top of loaded CrewConfig.
 */
export function applyRunnerOverrides(
  config: CrewConfig,
  args: RunnerCliArgs
): CrewConfig {
  return {
    ...config,
    ...(args.maxJobs !== undefined ? { maxJobsPerRun: args.maxJobs } : {}),
    ...(args.durationHours !== undefined
      ? { runDurationHours: args.durationHours }
      : {}),
    ...(args.cooldownSec !== undefined ? { cooldownSec: args.cooldownSec } : {})
  };
}

/**
 * Classify a failure reason string as fatal (requiring immediate circuit-breaker halt) or non-fatal.
 */
export function classifyFatalReason(reason: string | undefined): string | undefined {
  if (!reason) {
    return undefined;
  }
  if (FATAL_MODEL_PATTERN.test(reason)) {
    return `model_unavailable: ${reason}`;
  }
  if (FATAL_AUTH_PATTERN.test(reason)) {
    return `auth_error: ${reason}`;
  }
  if (FATAL_QUOTA_PATTERN.test(reason)) {
    return `quota_exceeded: ${reason}`;
  }
  return undefined;
}

/**
 * Classify thrown errors as fatal auth/quota/model-unavailable circuit-breaker conditions.
 */
export function classifyFatalError(error: unknown): string | undefined {
  if (error instanceof FatalCrewError) {
    return error.code;
  }
  if (error instanceof HttpApiError) {
    if (error.status === 401 || error.status === 403) {
      return `auth_error: HTTP ${String(error.status)}`;
    }
    if (error.status === 429) {
      return "quota_exceeded: HTTP 429";
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return classifyFatalReason(message);
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Query open PRs on the target repository to track open `night-shift` count and issue keys.
 */
export async function fetchOpenNightshiftPrs(
  targetRepo: string,
  githubToken: string,
  fetchFn?: HttpFetch,
  sleep?: SleepFn,
  githubBaseUrl = GITHUB_API_BASE
): Promise<OpenNightshiftPrsSummary> {
  const base = trimTrailingSlashes(githubBaseUrl);
  const issueKeys = new Set<string>();
  let openCount = 0;
  let page = 1;

  for (;;) {
    const url = `${base}/repos/${targetRepo}/pulls?state=open&per_page=100&page=${String(page)}`;
    const prs = await fetchJsonWithRetry<GitHubPullRaw[]>(
      url,
      {
        headers: {
          Authorization: `Bearer ${githubToken}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "night-shift-crew"
        }
      },
      {
        ...(fetchFn !== undefined ? { fetchFn } : {}),
        ...(sleep !== undefined ? { sleep } : {})
      }
    );

    for (const pr of prs) {
      const ref = pr.head?.ref ?? "";
      const hasLabel = (pr.labels ?? []).some(
        (label) => label.name === "night-shift"
      );
      if (ref.startsWith("nightshift/") || hasLabel) {
        openCount += 1;
      }
      if (ref.startsWith("nightshift/fix-")) {
        issueKeys.add(ref.slice("nightshift/fix-".length));
      }
    }

    if (prs.length < 100) {
      break;
    }
    page += 1;
  }

  return { openCount, issueKeys };
}

function createEventForwarderLogger(
  logger: JsonlStepLogger
): JsonlStepLogger {
  return {
    logFilePath: logger.logFilePath,
    logStep: () => undefined,
    logEvent: (input: EventLogInput) => {
      logger.logEvent(input);
    }
  } as unknown as JsonlStepLogger;
}

function toFixerIssueInput(
  jobId: string,
  issue: SonarIssueCandidate,
  ruleDescription?: string,
  runId?: string
): FixerIssueInput {
  return {
    jobId,
    ...(runId !== undefined ? { runId } : {}),
    issueKey: issue.issueKey,
    rule: issue.rule,
    message: issue.message,
    filePath: issue.filePath,
    ...(issue.line !== undefined ? { line: issue.line } : {}),
    ...(ruleDescription !== undefined ? { ruleDescription } : {})
  };
}

function asSonarIssueCandidate(value: unknown): SonarIssueCandidate {
  return value as SonarIssueCandidate;
}

function asFixerResult(value: unknown): FixerResult | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as FixerResult;
}

function asVerificationResult(value: unknown): VerificationResult | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as VerificationResult;
}

function buildConfigSummary(config: CrewConfig): JsonObject {
  return {
    targetRepo: config.targetRepo,
    targetBaseBranch: config.targetBaseBranch,
    sonarOrg: config.sonarOrg,
    sonarProjectKey: config.sonarTargetProjectKey,
    maxJobsPerRun: config.maxJobsPerRun,
    maxFilesPerFix: config.maxFilesPerFix,
    maxDiffLines: config.maxDiffLines,
    jobTimeoutMin: config.jobTimeoutMin,
    cooldownSec: config.cooldownSec,
    runDurationHours: config.runDurationHours,
    idlePollSec: config.idlePollSec,
    maxOpenNightshiftPrs: config.maxOpenNightshiftPrs,
    maxConsecutiveFailures: config.maxConsecutiveFailures,
    maxTirionCallsPerRun: config.maxTirionCallsPerRun,
    tirionProvider: config.tirionProvider,
    tirionModel: config.tirionModel
  };
}

async function resolveCrewGitSha(runCommand: CommandRunner): Promise<string> {
  try {
    const res = await runCommand("git", ["rev-parse", "--short", "HEAD"], {
      timeoutMs: 5_000
    });
    const sha = res.stdout.trim();
    return res.exitCode === 0 && sha.length > 0 ? sha : "unknown";
  } catch {
    return "unknown";
  }
}

function buildRunnerStepHandlers(params: {
  fixer: FixerAgent;
  verifier: VerifierAgent;
  getReviewer: () => ReviewerAgent;
  readDiff: (worktreePath: string) => Promise<string>;
  discardFix: (worktreePath: string) => Promise<void>;
  logger: JsonlStepLogger;
  runId: string;
  getRetryCount?: (jobId: string) => number;
  recordRetryStart?: (jobId: string) => void;
  getReviewDecision?: (jobId: string) => ReviewDecision | undefined;
  recordReviewDecision?: (jobId: string, decision: ReviewDecision) => void;
  markRejectedByReview?: (issueKey: string) => void;
  ensurePrLabel?: (prNumber: number) => Promise<void>;
}): CrewStepHandlers {
  return {
    discovered: (_input, ctx) => {
      const issue = ctx?.initialInput.issue;
      if (issue === undefined) {
        throw new Error("Missing issue payload in workflow initialInput");
      }
      return {
        step: "discovered",
        issue
      };
    },
    planned: (_input, ctx) => ({
      step: "planned",
      reason:
        typeof ctx?.initialInput.planReason === "string"
          ? ctx.initialInput.planReason
          : "approved",
      riskScore:
        typeof ctx?.initialInput.riskScore === "number"
          ? ctx.initialInput.riskScore
          : 0,
      estimatedEffortMin:
        typeof ctx?.initialInput.estimatedEffortMin === "number"
          ? ctx.initialInput.estimatedEffortMin
          : 0
    }),
    fixed: async (input, ctx) => {
      const rawIssue =
        ctx?.completedStepOutputs.discovered?.issue ?? ctx?.initialInput.issue;
      const issue = asSonarIssueCandidate(rawIssue);
      const jobId = typeof input.jobId === "string" ? input.jobId : "";
      const ruleDescription =
        typeof ctx?.initialInput.ruleDescription === "string"
          ? ctx.initialInput.ruleDescription
          : undefined;
      const fix = await params.fixer.applyFix(
        toFixerIssueInput(jobId, issue, ruleDescription, params.runId)
      );
      const fatal = classifyFatalReason(fix.reason);
      if (fatal !== undefined) {
        throw new FatalCrewError(fatal, fix.reason ?? fatal);
      }
      return {
        step: "fixed",
        fix: fix as unknown as JsonObject
      };
    },
    verified: async (input, ctx) => {
      const rawFix = ctx?.completedStepOutputs.fixed?.fix;
      const fix = asFixerResult(rawFix);
      if (fix === undefined || fix.status !== "fixed") {
        return {
          step: "verified",
          verification: {
            status: "failed",
            issueKey:
              typeof input.issueKey === "string" ? input.issueKey : "",
            branchName:
              typeof input.branchName === "string" ? input.branchName : "",
            gateStatus: "NONE",
            conditions: [],
            retried: false,
            reason: fix?.reason ?? "fix_not_applied"
          } as unknown as JsonObject
        };
      }

      const rawIssue =
        ctx?.completedStepOutputs.discovered?.issue ?? ctx?.initialInput.issue;
      const issue = asSonarIssueCandidate(rawIssue);
      const jobId = typeof input.jobId === "string" ? input.jobId : "";
      const issueKey =
        typeof input.issueKey === "string" ? input.issueKey : issue.issueKey;
      const branchName =
        typeof input.branchName === "string" ? input.branchName : fix.branchName;
      const ruleDescription =
        typeof ctx?.initialInput.ruleDescription === "string"
          ? ctx.initialInput.ruleDescription
          : undefined;
      const fixerInput = toFixerIssueInput(
        jobId,
        issue,
        ruleDescription,
        params.runId
      );

      let decision = params.getReviewDecision?.(jobId);
      if (decision === undefined) {
        try {
          const diffText = await params.readDiff(fix.worktreePath);
          decision = await params.getReviewer().review({
            issue: fixerInput,
            fix,
            diffText
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          params.logger.logEvent({
            event: "review.unavailable",
            runId: params.runId,
            data: { jobId, issueKey, reason: msg }
          });
          if (error instanceof ReviewUnavailableError) {
            throw error;
          }
          throw new ReviewUnavailableError(`review_unavailable: ${msg}`);
        }
        params.recordReviewDecision?.(jobId, decision);
      }

      if (decision.verdict === "reject") {
        await params.discardFix(fix.worktreePath);
        params.markRejectedByReview?.(issueKey);
        params.logger.logEvent({
          event: "review.rejected",
          runId: params.runId,
          data: {
            jobId,
            issueKey,
            source: decision.source,
            reasons: [...decision.reasons]
          }
        });
        return {
          step: "verified",
          verification: {
            status: "failed",
            issueKey,
            branchName,
            gateStatus: "NONE",
            conditions: [],
            retried: false,
            reason: "rejected_by_review",
            reviewReasons: [...decision.reasons]
          } as unknown as JsonObject
        };
      }

      const verification = await params.verifier.verify({
        issue: fixerInput,
        fix,
        fixer: params.fixer,
        retryCount: params.getRetryCount?.(jobId) ?? 0,
        onRetryStart: () => {
          params.recordRetryStart?.(jobId);
        }
      });
      return {
        step: "verified",
        verification: verification as unknown as JsonObject
      };
    },
    pr_opened: async (_input, ctx) => {
      const verification = asVerificationResult(
        ctx?.completedStepOutputs.verified?.verification
      );
      if (verification?.prNumber !== undefined && params.ensurePrLabel) {
        await params.ensurePrLabel(verification.prNumber);
      }
      return {
        step: "pr_opened",
        opened: verification?.prNumber !== undefined,
        ...(verification?.prNumber !== undefined
          ? { prNumber: verification.prNumber }
          : {}),
        ...(verification?.prUrl !== undefined ? { prUrl: verification.prUrl } : {}),
        status: verification?.status ?? "failed",
        ...(verification?.reason !== undefined
          ? { reason: verification.reason }
          : {})
      };
    },
    reported: (input, ctx) => {
      const fix = asFixerResult(ctx?.completedStepOutputs.fixed?.fix);
      const verification = asVerificationResult(
        ctx?.completedStepOutputs.verified?.verification
      );
      let outcome:
        | "completed"
        | "rejected"
        | "rejected_by_review"
        | "skipped_needs_permission"
        | "failed" = "failed";
      if (verification?.status === "passed") {
        outcome = "completed";
      } else if (verification?.reason === "rejected_by_review") {
        outcome = "rejected_by_review";
      } else if (fix?.reason?.startsWith("skipped_needs_permission")) {
        outcome = "skipped_needs_permission";
      } else if (fix?.status === "rejected") {
        outcome = "rejected";
      }

      const verifiedObj = ctx?.completedStepOutputs.verified?.verification;
      const reviewReasons =
        typeof verifiedObj === "object" &&
        verifiedObj !== null &&
        "reviewReasons" in verifiedObj &&
        Array.isArray(verifiedObj.reviewReasons)
          ? verifiedObj.reviewReasons
          : undefined;

      const summaryData: JsonObject = {
        jobId: typeof input.jobId === "string" ? input.jobId : "",
        issueKey: typeof input.issueKey === "string" ? input.issueKey : "",
        outcome,
        gateStatus: verification?.gateStatus ?? "NONE",
        retried: verification?.retried ?? false,
        ...(reviewReasons !== undefined ? { reviewReasons } : {}),
        ...(verification?.prNumber !== undefined
          ? { prNumber: verification.prNumber }
          : {}),
        ...(verification?.prUrl !== undefined
          ? { prUrl: verification.prUrl }
          : {}),
        ...(verification?.reason !== undefined
          ? { reason: verification.reason }
          : fix?.reason !== undefined
            ? { reason: fix.reason }
            : {})
      };

      params.logger.logEvent({
        event: "job.completed",
        runId: params.runId,
        data: summaryData
      });
      if (outcome === "skipped_needs_permission") {
        params.logger.logEvent({
          event: "job.skipped_needs_permission",
          runId: params.runId,
          data: {
            jobId: summaryData.jobId,
            issueKey: summaryData.issueKey,
            ...(summaryData.reason !== undefined
              ? { reason: summaryData.reason }
              : {})
          }
        });
      }

      return {
        step: "reported",
        ...summaryData
      };
    }
  };
}

class InterruptibleWaiter {
  private activeCancel: (() => void) | null = null;
  private cancelled = false;

  cancel(): void {
    this.cancelled = true;
    this.activeCancel?.();
    this.activeCancel = null;
  }

  private isCancelled(): boolean {
    return this.cancelled;
  }

  async wait(
    ms: number,
    customSleep?: SleepFn,
    shouldStop?: () => boolean
  ): Promise<void> {
    if (this.isCancelled() || ms <= 0 || shouldStop?.()) {
      return;
    }
    if (customSleep !== undefined) {
      await customSleep(ms);
      return;
    }
    let remaining = ms;
    while (remaining > 0) {
      if (this.isCancelled() || shouldStop?.()) {
        break;
      }
      const slice = Math.min(remaining, 250);
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(() => {
          this.activeCancel = null;
          resolveWait();
        }, slice);
        this.activeCancel = () => {
          clearTimeout(timer);
          resolveWait();
        };
      });
      remaining -= slice;
    }
  }
}

interface ActiveRunState {
  readonly runId: string;
  readonly startedAtMs: number;
  readonly config: CrewConfig;
  readonly logger: JsonlStepLogger;
  readonly clock: () => number;
  readonly counts: RunnerJobCounts;
  heartbeatState: HeartbeatState;
  tirionCalls: number;
  jobsAttempted: number;
  resumedJobs: number;
  consecutiveFailures: number;
  haltedReason: string | undefined;
  interruptSignal: NodeJS.Signals | undefined;
  stopRequested: boolean;
  lockHandle: AcquiredLock | undefined;
}

function logHeartbeat(state: ActiveRunState): void {
  if (state.lockHandle !== undefined) {
    try {
      refreshRunnerLock(
        state.lockHandle.lockFilePath,
        state.runId,
        process.pid,
        () => new Date(state.clock())
      );
    } catch {
      // Lock refresh failure will be surfaced on next run or cleanup
    }
  }
  state.logger.logEvent({
    event: "run.heartbeat",
    runId: state.runId,
    data: {
      uptimeMs: Math.max(0, state.clock() - state.startedAtMs),
      state: state.heartbeatState,
      jobsByState: { ...state.counts },
      tirionCalls: state.tirionCalls
    }
  });
}

function createJobOutcomeUpdater(state: ActiveRunState) {
  return async (
    workflowRunner: CrewWorkflowRunner,
    input: {
      jobId: string;
      issueKey: string;
      branchName: string;
      initialInput?: JsonObject;
    }
  ): Promise<void> => {
    state.heartbeatState = "working";
    state.jobsAttempted += 1;

    try {
      const execResult = await workflowRunner.runOrResumeJob(input);
      if (execResult.alreadyCompleted) {
        return;
      }

      const reported = execResult.stepOutputs.reported;
      const outcome =
        typeof reported?.outcome === "string" ? reported.outcome : undefined;

      if (outcome === "completed") {
        state.counts.completed += 1;
        state.consecutiveFailures = 0;
        return;
      }

      if (outcome === "rejected_by_review") {
        state.counts.rejectedByReview += 1;
        state.counts.rejected += 1;
        return;
      }
      if (outcome === "skipped_needs_permission") {
        state.counts.skippedNeedsPermission += 1;
        state.counts.rejected += 1;
        return;
      }
      if (outcome === "rejected") {
        state.counts.rejected += 1;
        return;
      }
      state.counts.failed += 1;
      state.consecutiveFailures += 1;

      const failedStepError = execResult.run.steps.find(
        (step) => step.status === "failed" && typeof step.error === "string"
      )?.error;
      const reason =
        failedStepError ??
        (typeof reported?.reason === "string" ? reported.reason : undefined);
      const fatal = classifyFatalReason(reason);
      if (fatal !== undefined) {
        state.counts.halted += 1;
        state.haltedReason = fatal;
        return;
      }
      if (failedStepError !== undefined) {
        state.logger.logEvent({
          event: "error",
          runId: state.runId,
          data: {
            jobId: input.jobId,
            issueKey: input.issueKey,
            message: failedStepError
          }
        });
      }
      if (state.consecutiveFailures >= state.config.maxConsecutiveFailures) {
        state.haltedReason = `consecutive_failures_reached (${String(state.consecutiveFailures)})`;
      }
    } catch (error) {
      state.counts.failed += 1;
      state.consecutiveFailures += 1;
      const fatal = classifyFatalError(error);
      if (fatal !== undefined) {
        state.counts.halted += 1;
        state.haltedReason = fatal;
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      state.logger.logEvent({
        event: "error",
        runId: state.runId,
        data: { jobId: input.jobId, issueKey: input.issueKey, message }
      });
      if (state.consecutiveFailures >= state.config.maxConsecutiveFailures) {
        state.haltedReason = `consecutive_failures_reached (${String(state.consecutiveFailures)})`;
      }
    }
  };
}

function logResumedJob(
  state: ActiveRunState,
  incomplete: IncompleteJobRun
): void {
  const completedSteps = incomplete.state.completedSteps;
  const lastCompletedStep = incomplete.state.currentStep ?? "none";
  state.logger.logEvent({
    event: "run.resumed",
    runId: state.runId,
    data: {
      jobId: incomplete.metadata.jobId,
      issueKey: incomplete.metadata.issueKey,
      lastCompletedStep,
      stepProgress: `step ${String(completedSteps.length)}/6`,
      skippedSteps: [...completedSteps]
    }
  });
}

function createRunnerAgents(
  config: CrewConfig,
  logger: JsonlStepLogger,
  deps: RunnerDependencies,
  runCommand: CommandRunner,
  clock: () => number,
  state: ActiveRunState
): {
  scout: ScoutAgent;
  getPlanner: () => PlannerAgent;
  getReviewer: () => ReviewerAgent;
  countedFixer: FixerAgent;
  verifier: VerifierAgent;
  getOpenPrs: () => Promise<OpenNightshiftPrsSummary>;
  seenUnfixableKeys: Set<string>;
} {
  const forwardLogger = createEventForwarderLogger(logger);
  const seenUnfixableKeys = new Set<string>();

  if (!config.sonarToken || !config.githubToken) {
    throw new Error("SONAR_TOKEN and GITHUB_TOKEN are required");
  }
  const sonarToken = config.sonarToken;
  const githubToken = config.githubToken;

  const getOpenPrs =
    deps.fetchOpenPrsFn ??
    (() =>
      fetchOpenNightshiftPrs(
        config.targetRepo,
        githubToken,
        deps.fetchFn,
        deps.sleep
      ));

  const rawFixer =
    deps.fixer ??
    createTirionFixer({
      targetRepoDir: config.targetRepoDir,
      workspacesDir: config.workspacesDir,
      stateDir: config.stateDir,
      baseBranch: config.targetBaseBranch,
      maxFilesPerFix: config.maxFilesPerFix,
      maxDiffLines: config.maxDiffLines,
      jobTimeoutMin: config.jobTimeoutMin,
      tirionCommand: config.tirionCommand,
      tirionProvider: config.tirionProvider,
      tirionModel: config.tirionModel,
      ...(config.targetTestCommand !== undefined
        ? { targetTestCommand: config.targetTestCommand }
        : {}),
      logger: forwardLogger,
      runCommand
    });

  const countedFixer: FixerAgent = {
    role: "fixer",
    applyFix: async (issueInput) => {
      state.tirionCalls += 1;
      return rawFixer.applyFix(issueInput);
    }
  };

  const verifier =
    deps.verifier ??
    createSonarVerifier({
      targetRepo: config.targetRepo,
      targetBaseBranch: config.targetBaseBranch,
      sonarProjectKey: config.sonarTargetProjectKey,
      sonarToken,
      githubToken,
      ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
      runCommand,
      clock,
      logger: forwardLogger
    });

  const scout =
    deps.scout ??
    createSonarScout({
      sonarToken,
      sonarOrg: config.sonarOrg,
      sonarProjectKey: config.sonarTargetProjectKey,
      openPrIssueKeys: async () => (await getOpenPrs()).issueKeys,
      ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {})
    });

  let plannerInstance = deps.planner;
  const getPlanner = (): PlannerAgent => {
    if (plannerInstance === undefined) {
      const modelSpec = resolvePlannerModelSpec(
        process.env,
        deps.plannerModelSpec
      );
      plannerInstance = createOmegaPlanner({
        provider: createProviderFromModel(modelSpec),
        modelId: modelSpec
      });
    }
    return plannerInstance;
  };

  let reviewerInstance = deps.reviewer;
  const getReviewer = (): ReviewerAgent => {
    if (reviewerInstance === undefined) {
      const modelSpec = resolvePlannerModelSpec(
        process.env,
        deps.reviewerModelSpec ?? deps.plannerModelSpec
      );
      reviewerInstance = createOmegaReviewer({
        provider: createProviderFromModel(modelSpec),
        modelId: modelSpec,
        clock: () => new Date(clock())
      });
    }
    return reviewerInstance;
  };

  return {
    scout,
    getPlanner,
    getReviewer,
    countedFixer,
    verifier,
    getOpenPrs,
    seenUnfixableKeys
  };
}

function shouldStopScheduling(
  state: ActiveRunState,
  deadlineMs: number
): string | undefined {
  if (state.interruptSignal !== undefined) {
    return `interrupted (${state.interruptSignal})`;
  }
  if (state.stopRequested || hasStopFile(state.config.stateDir)) {
    state.stopRequested = true;
    return "stop_requested";
  }
  if (state.haltedReason !== undefined) {
    return state.haltedReason;
  }
  if (state.clock() >= deadlineMs) {
    return "run_duration_elapsed";
  }
  if (state.jobsAttempted >= state.config.maxJobsPerRun) {
    return "max_jobs_per_run_reached";
  }
  if (state.tirionCalls >= state.config.maxTirionCallsPerRun) {
    return "max_tirion_calls_reached";
  }
  return undefined;
}

/**
 * Run the Tech Debt Night Crew unattended loop.
 */
export async function runNightCrew(
  deps: RunnerDependencies = {}
): Promise<RunnerOutcomeSummary> {
  const config = deps.config ?? loadConfig();
  validateLiveConfig(config);

  const clock = deps.clock ?? (() => Date.now());
  const startedAtMs = clock();
  const startedAt = new Date(startedAtMs).toISOString();
  const runId = deps.runId ?? `run-${randomUUID()}`;
  const runCommand = deps.runCommand ?? execCommand;
  const logger =
    deps.logger ??
    new JsonlStepLogger({
      runsDir: config.runsDir,
      fileName: `${runId}.jsonl`,
      clock: () => new Date(clock())
    });

  const preflightFn = deps.preflightFn ?? runPreflight;
  const preflightReport = await preflightFn({
    config,
    runCommand,
    ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {})
  });
  if (!preflightReport.passed) {
    throw new Error(
      `Preflight failed; refusing to start:\n${formatPreflightReport(preflightReport)}`
    );
  }

  const lockHandle = acquireRunnerLock({
    stateDir: config.stateDir,
    runId,
    clock: () => new Date(clock())
  });
  if (lockHandle.staleTakenOver !== undefined) {
    logger.logEvent({
      event: "run.lock.stale_taken_over",
      runId,
      data: {
        pid: process.pid,
        previousPid: lockHandle.staleTakenOver.pid,
        previousRunId: lockHandle.staleTakenOver.runId
      }
    });
  }
  if (clearStopFile(config.stateDir)) {
    logger.logEvent({
      event: "run.stop_file_cleared",
      runId,
      data: { notice: "Removed stale STOP file on startup" }
    });
  }

  const state: ActiveRunState = {
    runId,
    startedAtMs,
    config,
    logger,
    clock,
    counts: {
      completed: 0,
      failed: 0,
      rejected: 0,
      rejectedByReview: 0,
      skippedNeedsPermission: 0,
      halted: 0
    },
    heartbeatState: "working",
    tirionCalls: 0,
    jobsAttempted: 0,
    resumedJobs: 0,
    consecutiveFailures: 0,
    haltedReason: undefined,
    interruptSignal: undefined,
    stopRequested: false,
    lockHandle
  };

  const waiter = new InterruptibleWaiter();
  const handleSignal = (sig: NodeJS.Signals): void => {
    if (state.interruptSignal === undefined) {
      state.interruptSignal = sig;
      waiter.cancel();
    }
  };

  if (deps.registerSignals !== false) {
    process.on("SIGINT", handleSignal);
    process.on("SIGTERM", handleSignal);
  }

  const heartbeatIntervalMs = Math.max(
    1_000,
    config.heartbeatIntervalSec * 1_000
  );
  const heartbeatTimer = setInterval(() => {
    logHeartbeat(state);
  }, heartbeatIntervalMs);
  heartbeatTimer.unref();

  let stopReason: string;

  try {
    const crewGitSha = deps.crewGitSha ?? (await resolveCrewGitSha(runCommand));
    logger.logEvent({
      event: "run.started",
      runId,
      data: {
        config: buildConfigSummary(config),
        crewGitSha,
        nodeVersion: process.version
      }
    });

    const agents = createRunnerAgents(
      config,
      logger,
      deps,
      runCommand,
      clock,
      state
    );
    const ensurePrLabel =
      !deps.verifier && config.githubToken
        ? async (prNumber: number): Promise<void> => {
            await fetchJsonWithRetry<unknown>(
              `${GITHUB_API_BASE}/repos/${config.targetRepo}/issues/${String(prNumber)}/labels`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${config.githubToken ?? ""}`,
                  Accept: "application/vnd.github+json",
                  "Content-Type": "application/json",
                  "User-Agent": "night-shift-crew"
                },
                body: JSON.stringify({ labels: ["night-shift"] })
              },
              {
                ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
                ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {})
              }
            );
          }
        : undefined;
    const runnerRef: { current?: CrewWorkflowRunner } = {};
    const workflowRunner = createCrewWorkflowRunner({
      stateDir: config.stateDir,
      logger,
      clock,
      handlers: buildRunnerStepHandlers({
        fixer: agents.countedFixer,
        verifier: agents.verifier,
        getReviewer: agents.getReviewer,
        readDiff:
          deps.readDiffFn ??
          ((worktreePath) => readWorktreeDiff(worktreePath, runCommand)),
        discardFix: (worktreePath) =>
          resetWorktree(worktreePath, config.targetBaseBranch, runCommand),
        logger,
        runId,
        getRetryCount: (jobId) =>
          runnerRef.current?.jobStore.get(jobId)?.retryCount ?? 0,
        recordRetryStart: (jobId) => {
          runnerRef.current?.jobStore.updatePointers(jobId, { retryCount: 1 });
        },
        getReviewDecision: (jobId) =>
          runnerRef.current?.jobStore.get(jobId)?.reviewDecision,
        recordReviewDecision: (jobId, decision) => {
          runnerRef.current?.jobStore.updatePointers(jobId, {
            reviewDecision: decision
          });
        },
        markRejectedByReview: (issueKey) => {
          agents.seenUnfixableKeys.add(issueKey);
        },
        ...(ensurePrLabel !== undefined ? { ensurePrLabel } : {})
      })
    });
    runnerRef.current = workflowRunner;
    const runSingleJob = createJobOutcomeUpdater(state);
    const deadlineMs = startedAtMs + config.runDurationHours * 3_600_000;

    // 1. Resume any incomplete runs from prior crashes before scouting.
    const incompleteRuns = await workflowRunner.listIncompleteRuns();
    for (const incomplete of incompleteRuns) {
      const stopCheck = shouldStopScheduling(state, deadlineMs);
      if (stopCheck !== undefined) {
        stopReason = stopCheck;
        break;
      }
      logResumedJob(state, incomplete);
      state.resumedJobs += 1;
      await runSingleJob(workflowRunner, {
        jobId: incomplete.metadata.jobId,
        issueKey: incomplete.metadata.issueKey,
        branchName: incomplete.metadata.branchName
      });
    }

    // 2. Main Scout -> Planner -> Workflow cycle loop.
    let pendingQueue: PlannedCandidate[] = [];
    for (;;) {
      const stopCheck = shouldStopScheduling(state, deadlineMs);
      if (stopCheck !== undefined) {
        stopReason = stopCheck;
        break;
      }

      const openPrs = await agents.getOpenPrs();
      if (openPrs.openCount >= config.maxOpenNightshiftPrs) {
        stopReason = "max_open_nightshift_prs_reached";
        break;
      }

      if (pendingQueue.length === 0) {
        state.heartbeatState = "working";
        const scouted = await agents.scout.discover({
          projectKey: config.sonarTargetProjectKey,
          organization: config.sonarOrg,
          maxIssues: Math.max(10, config.maxJobsPerRun * 3)
        });
        const freshCandidates = scouted.issues.filter(
          (candidate) =>
            !openPrs.issueKeys.has(candidate.issueKey) &&
            !agents.seenUnfixableKeys.has(candidate.issueKey) &&
            workflowRunner.jobStore.getByIssueKey(candidate.issueKey) ===
              undefined
        );
        logger.logEvent({
          event: "scout.completed",
          runId,
          data: {
            totalFetched: scouted.totalFetched,
            candidateCount: freshCandidates.length,
            skippedInLedger: scouted.skippedInLedger
          }
        });

        if (freshCandidates.length > 0) {
          try {
            const planned = await agents.getPlanner().planBatch({
              issues: freshCandidates
            });
            for (const entry of [...planned.skipped, ...planned.needsYou]) {
              agents.seenUnfixableKeys.add(entry.issue.issueKey);
            }
            logger.logEvent({
              event: "planner.completed",
              runId,
              data: {
                approvedCount: planned.approved.length,
                skippedCount: planned.skipped.length,
                needsYouCount: planned.needsYou.length,
                needsYou: planned.needsYou.map((n) => ({
                  issueKey: n.issue.issueKey,
                  type: n.issue.type,
                  reason: n.reason
                }))
              }
            });
            pendingQueue = [...planned.approved];
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            logger.logEvent({
              event: "planner.failed",
              runId,
              data: {
                issueCount: freshCandidates.length,
                reason: message
              }
            });
            const fatal = classifyFatalError(error);
            if (fatal !== undefined) {
              state.haltedReason = fatal;
              continue;
            }
            state.consecutiveFailures += 1;
            if (
              state.consecutiveFailures >= state.config.maxConsecutiveFailures
            ) {
              state.haltedReason = `consecutive_failures_reached (${String(state.consecutiveFailures)})`;
              continue;
            }
          }
        }
      }

      const nextPlanned = pendingQueue.shift();
      if (nextPlanned === undefined) {
        const remainingMs = deadlineMs - clock();
        if (remainingMs <= 0) {
          stopReason = "run_duration_elapsed";
          break;
        }
        state.heartbeatState = "idle";
        const idleWaitMs = Math.min(config.idlePollSec * 1_000, remainingMs);
        await waiter.wait(idleWaitMs, deps.sleep, () =>
          hasStopFile(config.stateDir)
        );
        continue;
      }

      const issue = nextPlanned.issue;
      const ruleDescription = await agents.scout.fetchRuleDescription(issue.rule);
      const jobId = `job-${runId}-${issue.issueKey}`;
      const branchName = branchNameForIssue(issue.issueKey);

      await runSingleJob(workflowRunner, {
        jobId,
        issueKey: issue.issueKey,
        branchName,
        initialInput: {
          issue: issue as unknown as JsonObject,
          planReason: nextPlanned.reason,
          riskScore: nextPlanned.riskScore,
          estimatedEffortMin: nextPlanned.estimatedEffortMin,
          ...(ruleDescription !== undefined ? { ruleDescription } : {})
        }
      });

      if (shouldStopScheduling(state, deadlineMs) === undefined && config.cooldownSec > 0) {
        state.heartbeatState = "cooldown";
        const remainingMs = Math.max(0, deadlineMs - clock());
        await waiter.wait(
          Math.min(config.cooldownSec * 1_000, remainingMs),
          deps.sleep,
          () => hasStopFile(config.stateDir)
        );
      }
    }

    const endedAt = new Date(clock()).toISOString();
    const outcomeStatus: RunnerOutcomeSummary["status"] =
      state.interruptSignal !== undefined
        ? "interrupted"
        : state.haltedReason !== undefined
          ? "halted"
          : "finished";

    const summary: RunnerOutcomeSummary = {
      runId,
      status: outcomeStatus,
      stopReason,
      startedAt,
      endedAt,
      jobsAttempted: state.jobsAttempted,
      resumedJobs: state.resumedJobs,
      tirionCalls: state.tirionCalls,
      counts: { ...state.counts },
      logFilePath: logger.logFilePath
    };

    if (deps.onRunComplete !== undefined) {
      await deps.onRunComplete(summary);
    }

    if (state.stopRequested) {
      logger.logEvent({
        event: "run.stop_requested",
        runId,
        data: { stopReason: "stop_requested" }
      });
    }

    const terminalEvent =
      outcomeStatus === "interrupted"
        ? "run.interrupted"
        : outcomeStatus === "halted"
          ? "run.halted"
          : "run.finished";
    logger.logEvent({
      event: terminalEvent,
      runId,
      data: {
        stopReason,
        jobsAttempted: state.jobsAttempted,
        resumedJobs: state.resumedJobs,
        tirionCalls: state.tirionCalls,
        counts: { ...state.counts }
      }
    });

    try {
      const facts = loadRunFacts({
        runsDir: config.runsDir,
        stateDir: config.stateDir,
        runId,
        heartbeatIntervalSec: config.heartbeatIntervalSec
      });
      await generateMorningReport({
        facts,
        reportsDir: resolve(config.runsDir, "reports"),
        logger,
        ...(config.discordWebhookUrl !== undefined
          ? { discordWebhookUrl: config.discordWebhookUrl }
          : {}),
        ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {})
      });
    } catch (error) {
      logger.logEvent({
        event: "reporter.fallback",
        runId,
        data: { reason: error instanceof Error ? error.message : String(error) }
      });
    }

    return summary;
  } finally {
    clearInterval(heartbeatTimer);
    if (deps.registerSignals !== false) {
      process.off("SIGINT", handleSignal);
      process.off("SIGTERM", handleSignal);
    }
    releaseRunnerLock(lockHandle.lockFilePath, runId);
  }
}

/**
 * CLI entrypoint for `npm start`.
 */
export async function runNightCrewCli(
  argv: readonly string[] = process.argv.slice(2)
): Promise<number> {
  const args = parseRunnerArgs(argv);
  const config = applyRunnerOverrides(loadConfig(), args);
  const summary = await runNightCrew({ config });
  return summary.status === "halted" ? 1 : 0;
}

const currentFile = fileURLToPath(import.meta.url);
if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === currentFile
) {
  runNightCrewCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exitCode = 1;
    });
}
