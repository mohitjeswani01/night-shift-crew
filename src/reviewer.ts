import {
  jsonObjectOutput,
  type ModelProvider
} from "@future-agi/omega-core";
import { agent, createOmega } from "@future-agi/omega-sdk";
import type {
  BehaviorRisk,
  ReviewDecision,
  ReviewInput,
  ReviewerAgent,
  ReviewVerdict
} from "./agents/reviewer.js";
import { runGit, type CommandRunner } from "./exec.js";

const DEFAULT_MAX_DIFF_CHARS = 8_000;

const SUPPRESSION_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "NOSONAR", pattern: /\bNOSONAR\b/i },
  { label: "eslint-disable", pattern: /\beslint-disable(?:-next-line|-line)?\b/i },
  { label: "@ts-ignore", pattern: /@ts-ignore\b/ },
  { label: "@ts-nocheck", pattern: /@ts-nocheck\b/ },
  { label: "coverage ignore", pattern: /(?:\/\/|\/\*)\s*(?:istanbul|c8|v8)\s+ignore\b/i }
];

export const TEST_FILE_PATTERN =
  /((?:^|\/)(?:tests?|__tests__)\/)|(\.(?:test|spec)\.[^.]+$)/i;

const PROTECTED_CONFIG_PATTERN =
  /(?:^|\/)(?:package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|[^/]+\.lock|\.github\/workflows\/.+|tsconfig[^/]*\.json|eslint\.config\.[^/]+|vitest\.config\.[^/]+|sonar-project\.properties|\.env(?:\.[^/]+)?)$/i;

const LOCKFILE_OR_PKG_PATTERN =
  /(?:^|\/)(?:package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|[^/]+\.lock)$/i;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._-]{8,}\b/,
  /\bsk-[A-Za-z0-9_-]{8,}\b/,
  /\bsqp_[A-Za-z0-9]{8,}\b/,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{8,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{12,}\b/,
  /\bAIza[0-9A-Za-z_-]{16,}\b/,
  /-----BEGIN\s+(?:[A-Z]+\s+)?PRIVATE KEY-----/,
  /\b(?:api_?key|secret|password|auth_?token|access_?token)\s*[:=]\s*["'](?!(?:your_|placeholder|example|dummy|test|\[REDACTED\]|<))[^"']{8,}["']/i
];

export interface LlmReviewVerdict {
  readonly verdict: ReviewVerdict;
  readonly scopeOk: boolean;
  readonly behaviorRisk: BehaviorRisk;
  readonly reasons: readonly string[];
}

export interface OmegaReviewerOptions {
  readonly provider: ModelProvider;
  readonly modelId?: string;
  readonly maxDiffChars?: number;
  readonly clock?: () => Date;
}

export class ReviewUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewUnavailableError";
  }
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function extractAddedLines(diffText: string): string[] {
  const added: string[] = [];
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      added.push(line.slice(1));
    }
  }
  return added;
}

function extractDiffSections(
  diffText: string
): Array<{ filePath: string; addedLines: string[] }> {
  const sections: Array<{ filePath: string; addedLines: string[] }> = [];
  let current: { filePath: string; addedLines: string[] } | undefined;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const parts = line.split(" ");
      const bPath = parts.at(-1)?.replace(/^b\//, "") ?? "";
      current = { filePath: normalizePath(bPath), addedLines: [] };
      sections.push(current);
    } else if (current && line.startsWith("+") && !line.startsWith("+++")) {
      current.addedLines.push(line.slice(1));
    }
  }
  return sections;
}

const DEP_SECTION_KEYS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies"
] as const;

const DEP_VERSION_PREFIX_CHARS = "^~>=<0123456789*x";

function isDepSectionLine(line: string): boolean {
  const trimmed = line.trimStart();
  return DEP_SECTION_KEYS.some((key) => {
    const quoted = `"${key}"`;
    return (
      trimmed.startsWith(quoted) &&
      trimmed.slice(quoted.length).trimStart().startsWith(":")
    );
  });
}

function isDepVersionLine(line: string): boolean {
  const colonIdx = line.indexOf(":");
  if (colonIdx <= 0) {
    return false;
  }
  const before = line.slice(0, colonIdx).trim();
  if (
    before.length < 3 ||
    !before.startsWith('"') ||
    !before.endsWith('"') ||
    before.slice(1, -1).includes('"')
  ) {
    return false;
  }
  let after = line.slice(colonIdx + 1).trim();
  if (after.endsWith(",")) {
    after = after.slice(0, -1).trimEnd();
  }
  if (after.length < 3 || !after.startsWith('"') || !after.endsWith('"')) {
    return false;
  }
  const firstVersionChar = after[1] ?? "";
  return firstVersionChar.length === 1 && DEP_VERSION_PREFIX_CHARS.includes(firstVersionChar);
}

export function checkAddedDependencies(diffText: string): boolean {
  const sections = extractDiffSections(diffText);
  for (const section of sections) {
    if (!LOCKFILE_OR_PKG_PATTERN.test(section.filePath)) {
      continue;
    }
    for (const line of section.addedLines) {
      if (
        isDepSectionLine(line) ||
        isDepVersionLine(line) ||
        line.includes('"node_modules/')
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Deterministic hard checks applied BEFORE and independent of the review LLM.
 * Returns a list of rejection reasons (empty if all hard checks pass).
 */
export function evaluateReviewHardChecks(input: ReviewInput): string[] {
  const reasons: string[] = [];
  const flaggedPath = normalizePath(input.issue.filePath);
  const addedLines = extractAddedLines(input.diffText);

  for (const { label, pattern } of SUPPRESSION_PATTERNS) {
    if (addedLines.some((line) => pattern.test(line))) {
      reasons.push(`hard_check: added suppression marker (${label})`);
    }
  }

  for (const rawFile of input.fix.changedFiles) {
    const filePath = normalizePath(rawFile);
    if (TEST_FILE_PATTERN.test(filePath)) {
      reasons.push(`hard_check: modified or deleted test file (${filePath})`);
    }
    if (PROTECTED_CONFIG_PATTERN.test(filePath) && filePath !== flaggedPath) {
      reasons.push(
        `hard_check: touched protected config/CI/package file (${filePath}) outside flagged issue (${flaggedPath})`
      );
    }
  }

  if (checkAddedDependencies(input.diffText)) {
    reasons.push("hard_check: added new dependencies");
  }

  for (const line of addedLines) {
    if (SECRET_PATTERNS.some((pattern) => pattern.test(line))) {
      reasons.push("hard_check: added potential secret or credential");
      break;
    }
  }

  return reasons;
}

/**
 * Truncate diff text to a bounded size for prompt safety.
 */
export function truncateDiffForReview(
  diffText: string,
  maxChars = DEFAULT_MAX_DIFF_CHARS
): string {
  if (diffText.length <= maxChars) {
    return diffText;
  }
  const omitted = diffText.length - maxChars;
  return `${diffText.slice(0, maxChars)}\n... [diff truncated, ${String(omitted)} chars omitted]`;
}

/**
 * Read the full unified diff (including staged/unstaged changes) for a worktree.
 */
export async function readWorktreeDiff(
  worktreePath: string,
  runCommand: CommandRunner
): Promise<string> {
  const res = await runGit(runCommand, worktreePath, ["diff", "HEAD"]);
  return res.stdout;
}

function buildReviewPrompt(input: ReviewInput, maxDiffChars: number): string {
  const testSummary = input.fix.testOutput
    ? `Tests ran; output excerpt:\n${input.fix.testOutput.slice(0, 1000)}`
    : "Configured target tests passed (or none configured).";

  return [
    "Review this candidate diff before it leaves the machine.",
    `Issue Key: ${input.issue.issueKey}`,
    `Rule: ${input.issue.rule}`,
    `Message: ${input.issue.message}`,
    `Location: ${input.issue.filePath}${input.issue.line !== undefined ? `:${String(input.issue.line)}` : ""}`,
    ...(input.issue.ruleDescription
      ? [`Rule Description: ${input.issue.ruleDescription.slice(0, 800)}`]
      : []),
    `Test Result: ${testSummary}`,
    "",
    "Diff:",
    truncateDiffForReview(input.diffText, maxDiffChars)
  ].join("\n");
}

/**
 * Create a ReviewerAgent backed by deterministic hard checks + an Omega structured-output LLM agent.
 */
export function createOmegaReviewer(
  options: OmegaReviewerOptions
): ReviewerAgent {
  const clock = options.clock ?? (() => new Date());
  const maxDiffChars = options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS;

  const reviewerSpec = agent({
    id: "tech-debt-reviewer",
    name: "Tech Debt Reviewer",
    instructions: [
      "You are a strict senior code reviewer gating an automated overnight fix before git push.",
      "Approve ONLY if the diff addresses exactly the flagged SonarQube issue, changes no unrelated code, removes no logic, guards, or tests, and keeps runtime behavior the same.",
      "Set verdict='reject' if scopeOk is false or behaviorRisk is not 'low'."
    ].join(" "),
    model: options.modelId ?? options.provider.id,
    tools: [],
    output: jsonObjectOutput<LlmReviewVerdict>(
      {
        verdict: { type: "string", enum: ["approve", "reject"] },
        scopeOk: "boolean",
        behaviorRisk: { type: "string", enum: ["low", "medium", "high"] },
        reasons: { type: "array", items: "string" }
      },
      {
        description: "Strict pre-push code review verdict."
      }
    )
  });

  const app = createOmega({
    providers: [options.provider],
    agents: [reviewerSpec],
    defaultAgent: "tech-debt-reviewer"
  });

  return {
    role: "reviewer",

    async review(input: ReviewInput): Promise<ReviewDecision> {
      const hardReasons = evaluateReviewHardChecks(input);
      if (hardReasons.length > 0) {
        return {
          verdict: "reject",
          scopeOk: false,
          behaviorRisk: "high",
          reasons: hardReasons,
          source: "hard_check",
          reviewedAt: clock().toISOString()
        };
      }

      let value: LlmReviewVerdict;
      try {
        const res = await app.runJson<LlmReviewVerdict>(
          "tech-debt-reviewer",
          buildReviewPrompt(input, maxDiffChars)
        );
        value = res.value;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new ReviewUnavailableError(`review_unavailable: ${msg}`);
      }

      const reasons =
        value.reasons.length > 0
          ? [...value.reasons]
          : ["llm_review_completed"];
      const approved =
        value.verdict === "approve" &&
        value.scopeOk &&
        value.behaviorRisk === "low";

      if (!approved && value.verdict === "approve") {
        reasons.push(
          `rejected due to scopeOk=${String(value.scopeOk)}, behaviorRisk=${value.behaviorRisk}`
        );
      }

      return {
        verdict: approved ? "approve" : "reject",
        scopeOk: value.scopeOk,
        behaviorRisk: value.behaviorRisk,
        reasons,
        source: "llm",
        reviewedAt: clock().toISOString()
      };
    }
  };
}

