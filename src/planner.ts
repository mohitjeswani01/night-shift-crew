import {
  jsonObjectOutput,
  type ModelProvider
} from "@future-agi/omega-core";
import { agent, createOmega } from "@future-agi/omega-sdk";
import type {
  PlannedCandidate,
  PlannerAgent,
  PlannerBatchInput,
  PlannerBatchResult,
  SkippedCandidate
} from "./agents/planner.js";
import type { SonarIssueCandidate, SonarSeverity } from "./agents/scout.js";

const MAX_EFFORT_MINUTES = 30;

const SEVERITY_WEIGHT: Readonly<Record<SonarSeverity, number>> = {
  INFO: 0,
  MINOR: 1,
  MAJOR: 2,
  CRITICAL: 3,
  BLOCKER: 4
};

const RISKY_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.lock)$/i,
  /(?:^|\/)\.env(?:\..+)?$/i,
  /(?:^|\/)\.github\/workflows\//i,
  /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|eslint\.config\.[^/]+|vitest\.config\.[^/]+|sonar-project\.properties)$/i,
  /(?:^|\/)(?:tests?|__tests__)\//i,
  /\.(?:test|spec)\.[^.]+$/i
];

export interface LlmPlanVerdict {
  readonly safeToAutofix: boolean;
  readonly reason: string;
  readonly riskScore: number;
  readonly estimatedEffortMin: number;
}

export type GuardrailDecision =
  | { readonly allowed: true; readonly effortMinutes: number }
  | {
      readonly allowed: false;
      readonly bucket: "needs_you" | "skipped";
      readonly reason: string;
    };

export interface OmegaPlannerOptions {
  readonly provider: ModelProvider;
  readonly modelId?: string;
  readonly callTimeoutMs?: number;
  readonly interCallDelayMs?: number;
  readonly rateLimitMaxRetries?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_PLANNER_CALL_TIMEOUT_MS = 45_000;
const DEFAULT_INTER_CALL_DELAY_MS = 4_500;
const DEFAULT_RATE_LIMIT_MAX_RETRIES = 3;
const DEFAULT_RATE_LIMIT_RETRY_MS = 15_000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });

function isRateLimitError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("rate limit")
  );
}

function parseRetryDelayMs(error: unknown): number {
  const msg = error instanceof Error ? error.message : String(error);
  const match = /retry(?:Delay|[_ ]after| in)[^0-9]{0,12}(\d+(?:\.\d+)?)\s*(ms|s)?/i.exec(msg);
  if (!match?.[1]) {
    return DEFAULT_RATE_LIMIT_RETRY_MS;
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_RATE_LIMIT_RETRY_MS;
  }
  const unit = match[2]?.toLowerCase();
  const ms = unit === "ms" ? value : value * 1000;
  return Math.max(1_000, Math.min(60_000, Math.ceil(ms) + 500));
}

async function runWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  issueKey: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `planner_timeout: LLM call for ${issueKey} exceeded ${String(timeoutMs)}ms`
            )
          );
        }, timeoutMs);
        timer.unref();
      })
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Parse SonarQube effort strings like "5min", "1h", "1h 30min", or "2d".
 */
export function parseEffortMinutes(effort: string | undefined): number | undefined {
  if (!effort) {
    return undefined;
  }
  const normalized = effort.trim().toLowerCase();
  if (normalized.length === 0) {
    return undefined;
  }
  let total = 0;
  let matched = false;
  for (const match of normalized.matchAll(/(\d+)\s*(d|h|min|m)\b/g)) {
    const value = Number.parseInt(match[1] ?? "0", 10);
    const unit = match[2];
    matched = true;
    if (unit === "d") {
      total += value * 480;
    } else if (unit === "h") {
      total += value * 60;
    } else {
      total += value;
    }
  }
  return matched ? total : undefined;
}

export function isRiskyFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return RISKY_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
}

const ALLOWED_AUTOFIX_TYPES: ReadonlySet<string> = new Set([
  "CODE_SMELL",
  "BUG"
]);

/**
 * Deterministic hard guardrails that override any LLM recommendation.
 */
export function evaluateHardGuardrails(
  issue: SonarIssueCandidate
): GuardrailDecision {
  if (
    issue.type === "VULNERABILITY" ||
    issue.type === "SECURITY_HOTSPOT"
  ) {
    return {
      allowed: false,
      bucket: "needs_you",
      reason: `security_issue_requires_human (${issue.type})`
    };
  }

  if (!ALLOWED_AUTOFIX_TYPES.has(issue.type)) {
    return {
      allowed: false,
      bucket: "skipped",
      reason: `unsupported_type (${issue.type})`
    };
  }

  if (issue.multiFileFlow) {
    return {
      allowed: false,
      bucket: "skipped",
      reason: "multi_file_flow"
    };
  }

  if (isRiskyFilePath(issue.filePath)) {
    return {
      allowed: false,
      bucket: "skipped",
      reason: `risky_file_path (${issue.filePath})`
    };
  }

  const effortMinutes = parseEffortMinutes(issue.effort) ?? 15;
  if (effortMinutes > MAX_EFFORT_MINUTES) {
    return {
      allowed: false,
      bucket: "skipped",
      reason: `effort_exceeds_30min (${String(effortMinutes)}min)`
    };
  }

  return { allowed: true, effortMinutes };
}

function buildPlannerPrompt(
  issue: SonarIssueCandidate,
  effortMinutes: number
): string {
  return [
    "Evaluate whether this SonarQube issue is safe for an automated single-file fix.",
    `Issue: ${issue.issueKey}`,
    `Type: ${issue.type}`,
    `Severity: ${issue.severity}`,
    `Rule: ${issue.rule}`,
    `File: ${issue.filePath}${issue.line !== undefined ? `:${String(issue.line)}` : ""}`,
    `Estimated effort: ${String(effortMinutes)} min`,
    `Message: ${issue.message}`
  ].join("\n");
}

function comparePlanned(a: PlannedCandidate, b: PlannedCandidate): number {
  if (a.riskScore !== b.riskScore) {
    return a.riskScore - b.riskScore;
  }
  if (a.estimatedEffortMin !== b.estimatedEffortMin) {
    return a.estimatedEffortMin - b.estimatedEffortMin;
  }
  return SEVERITY_WEIGHT[a.issue.severity] - SEVERITY_WEIGHT[b.issue.severity];
}

/**
 * Create a PlannerAgent backed by an Omega structured-output LLM agent
 * with deterministic hard guardrails enforced in code.
 */
export function createOmegaPlanner(options: OmegaPlannerOptions): PlannerAgent {
  const plannerSpec = agent({
    id: "tech-debt-planner",
    name: "Tech Debt Planner",
    instructions: [
      "You triage SonarQube issues for automated overnight remediation.",
      "Approve only localized, low-risk fixes with clear intent.",
      "Provide a concise reason, riskScore (1=lowest risk, 10=highest), and estimatedEffortMin."
    ].join(" "),
    model: options.modelId ?? options.provider.id,
    tools: [],
    output: jsonObjectOutput<LlmPlanVerdict>(
      {
        safeToAutofix: "boolean",
        reason: "string",
        riskScore: "integer",
        estimatedEffortMin: "integer"
      },
      {
        description: "Safety verdict and effort estimate for one SonarQube issue."
      }
    )
  });

  const app = createOmega({
    providers: [options.provider],
    agents: [plannerSpec],
    defaultAgent: "tech-debt-planner"
  });

  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_PLANNER_CALL_TIMEOUT_MS;
  const interCallDelayMs =
    options.interCallDelayMs ?? DEFAULT_INTER_CALL_DELAY_MS;
  const rateLimitMaxRetries =
    options.rateLimitMaxRetries ?? DEFAULT_RATE_LIMIT_MAX_RETRIES;
  const sleep = options.sleep ?? defaultSleep;

  async function callPlannerWithRetry(
    prompt: string,
    issueKey: string
  ): Promise<LlmPlanVerdict> {
    for (let attempt = 0; attempt <= rateLimitMaxRetries; attempt += 1) {
      try {
        const { value } = await runWithTimeout(
          app.runJson<LlmPlanVerdict>("tech-debt-planner", prompt),
          callTimeoutMs,
          issueKey
        );
        return value;
      } catch (error) {
        if (isRateLimitError(error) && attempt < rateLimitMaxRetries) {
          await sleep(parseRetryDelayMs(error));
          continue;
        }
        throw error;
      }
    }
    throw new Error(`Planner exhausted rate-limit retries for ${issueKey}`);
  }

  return {
    role: "planner",

    async planBatch(input: PlannerBatchInput): Promise<PlannerBatchResult> {
      const approved: PlannedCandidate[] = [];
      const skipped: SkippedCandidate[] = [];
      const needsYou: SkippedCandidate[] = [];
      let llmCalls = 0;

      for (const issue of input.issues) {
        const guard = evaluateHardGuardrails(issue);
        if (!guard.allowed) {
          const entry: SkippedCandidate = { issue, reason: guard.reason };
          if (guard.bucket === "needs_you") {
            needsYou.push(entry);
          } else {
            skipped.push(entry);
          }
          continue;
        }

        if (llmCalls > 0 && interCallDelayMs > 0) {
          await sleep(interCallDelayMs);
        }
        llmCalls += 1;

        const prompt = buildPlannerPrompt(issue, guard.effortMinutes);
        const value = await callPlannerWithRetry(prompt, issue.issueKey);
        const rawValue: unknown = value;
        if (
          typeof rawValue !== "object" ||
          rawValue === null ||
          typeof (rawValue as Partial<LlmPlanVerdict>).safeToAutofix !==
            "boolean"
        ) {
          throw new Error(
            `Planner returned empty or invalid structured output for ${issue.issueKey} (check if model returns reasoning_content with content: null)`
          );
        }

        // Hard guardrails override LLM even if LLM approves an oversized effort.
        const llmEffort = Number.isFinite(value.estimatedEffortMin)
          ? Math.max(1, value.estimatedEffortMin)
          : guard.effortMinutes;
        if (llmEffort > MAX_EFFORT_MINUTES) {
          skipped.push({
            issue,
            reason: `effort_exceeds_30min (${String(llmEffort)}min)`
          });
          continue;
        }

        if (!value.safeToAutofix) {
          skipped.push({
            issue,
            reason: value.reason || "rejected_by_planner"
          });
          continue;
        }

        approved.push({
          issue,
          reason: value.reason || "safe_localized_fix",
          riskScore: Math.max(1, Math.min(10, value.riskScore)),
          estimatedEffortMin: Math.min(guard.effortMinutes, llmEffort)
        });
      }

      approved.sort(comparePlanned);
      return { approved, skipped, needsYou };
    }
  };
}

