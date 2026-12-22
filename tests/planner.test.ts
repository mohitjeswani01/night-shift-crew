import { functionModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import type { SonarIssueCandidate } from "../src/agents/scout.js";
import {
  createOmegaPlanner,
  evaluateHardGuardrails,
  isRiskyFilePath,
  parseEffortMinutes
} from "../src/planner.js";

function makeIssue(
  overrides: Partial<SonarIssueCandidate> = {}
): SonarIssueCandidate {
  return {
    issueKey: "SQ-1",
    rule: "typescript:S1481",
    type: "CODE_SMELL",
    severity: "MINOR",
    component: "proj:src/util.ts",
    filePath: "src/util.ts",
    line: 10,
    effort: "5min",
    message: "Remove unused variable",
    multiFileFlow: false,
    ...overrides
  };
}

describe("Planner guardrails and Omega LLM triage", () => {
  it("parses effort durations and detects risky file paths", () => {
    expect(parseEffortMinutes("5min")).toBe(5);
    expect(parseEffortMinutes("30m")).toBe(30);
    expect(parseEffortMinutes("")).toBeUndefined();
    expect(parseEffortMinutes("1h 30min")).toBe(90);
    expect(parseEffortMinutes("1d")).toBe(480);
    expect(parseEffortMinutes(undefined)).toBeUndefined();
    expect(parseEffortMinutes("invalid")).toBeUndefined();

    expect(isRiskyFilePath("package-lock.json")).toBe(true);
    expect(isRiskyFilePath(".github/workflows/build.yml")).toBe(true);
    expect(isRiskyFilePath("tests/config.test.ts")).toBe(true);
    expect(isRiskyFilePath("src/app.ts")).toBe(false);
  });

  it("enforces deterministic hard guardrails before LLM triage", () => {
    expect(
      evaluateHardGuardrails(makeIssue({ type: "VULNERABILITY" }))
    ).toMatchObject({ allowed: false, bucket: "needs_you" });
    expect(
      evaluateHardGuardrails(makeIssue({ type: "SECURITY_HOTSPOT" }))
    ).toMatchObject({ allowed: false, bucket: "needs_you" });
    expect(
      evaluateHardGuardrails(
        makeIssue({ type: "UNKNOWN" as SonarIssueCandidate["type"] })
      )
    ).toMatchObject({ allowed: false, bucket: "skipped" });
    expect(
      evaluateHardGuardrails(makeIssue({ multiFileFlow: true }))
    ).toMatchObject({ allowed: false, bucket: "skipped", reason: "multi_file_flow" });
    expect(
      evaluateHardGuardrails(makeIssue({ filePath: "package-lock.json" }))
    ).toMatchObject({ allowed: false, bucket: "skipped" });
    expect(
      evaluateHardGuardrails(makeIssue({ effort: "45min" }))
    ).toMatchObject({ allowed: false, bucket: "skipped" });
    expect(evaluateHardGuardrails(makeIssue({ effort: "15min" }))).toEqual({
      allowed: true,
      effortMinutes: 15
    });
  });

  it("uses Omega structured output, enforces LLM effort override, and ranks safest/quickest first", async () => {
    const llmPrompts: string[] = [];
    const model = functionModel({
      id: "planner-test-model",
      respond: (req) => {
        const rawContent = req.messages.findLast((m) => m.role === "user")?.content;
        const userText = typeof rawContent === "string" ? rawContent : "";
        llmPrompts.push(userText);

        if (userText.includes("SQ-SAFE-FAST")) {
          return {
            content: JSON.stringify({
              safeToAutofix: true,
              reason: "",
              riskScore: 1,
              estimatedEffortMin: 2
            })
          };
        }
        if (userText.includes("SQ-SAFE-SLOWER")) {
          return {
            content: JSON.stringify({
              safeToAutofix: true,
              reason: "Minor refactor",
              riskScore: 3,
              estimatedEffortMin: 10
            })
          };
        }
        if (userText.includes("SQ-LLM-OVER-EFFORT")) {
          return {
            content: JSON.stringify({
              safeToAutofix: true,
              reason: "LLM thinks safe but over 30m",
              riskScore: 2,
              estimatedEffortMin: 45
            })
          };
        }
        return {
          content: JSON.stringify({
            safeToAutofix: false,
            reason: "",
            riskScore: 8,
            estimatedEffortMin: 20
          })
        };
      }
    });

    const planner = createOmegaPlanner({
      provider: model,
      modelId: "planner-test-model",
      interCallDelayMs: 0
    });
    const result = await planner.planBatch({
      issues: [
        makeIssue({ issueKey: "SQ-VULN", type: "VULNERABILITY" }),
        makeIssue({ issueKey: "SQ-SAFE-SLOWER", effort: "15min", type: "BUG" }),
        makeIssue({ issueKey: "SQ-LLM-REJECT", line: undefined }),
        makeIssue({ issueKey: "SQ-LLM-OVER-EFFORT", effort: "10min" }),
        makeIssue({ issueKey: "SQ-SAFE-FAST", effort: "5min" })
      ]
    });

    // Security issue never sent to LLM; routed straight to needsYou.
    expect(llmPrompts).toHaveLength(4);
    expect(result.needsYou.map((item) => item.issue.issueKey)).toEqual([
      "SQ-VULN"
    ]);
    expect(result.skipped.map((item) => item.issue.issueKey)).toEqual([
      "SQ-LLM-REJECT",
      "SQ-LLM-OVER-EFFORT"
    ]);
    expect(result.skipped[0]?.reason).toBe("rejected_by_planner");
    // Ranked safest (riskScore=1) and quickest first.
    expect(result.approved.map((item) => item.issue.issueKey)).toEqual([
      "SQ-SAFE-FAST",
      "SQ-SAFE-SLOWER"
    ]);
    expect(result.approved[0]?.reason).toBe("safe_localized_fix");
  });

  it("times out hung LLM calls and rejects empty structured outputs clearly", async () => {
    const hangingProvider = functionModel({
      id: "test:hang-planner",
      respond: async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { content: "{}" };
      }
    });
    const timeoutPlanner = createOmegaPlanner({
      provider: hangingProvider,
      callTimeoutMs: 25
    });
    await expect(
      timeoutPlanner.planBatch({ issues: [makeIssue()] })
    ).rejects.toThrow("planner_timeout");

    const emptyProvider = functionModel({
      id: "test:empty-planner",
      respond: () => ({ content: "" })
    });
    const emptyPlanner = createOmegaPlanner({
      provider: emptyProvider,
      interCallDelayMs: 0
    });
    await expect(
      emptyPlanner.planBatch({ issues: [makeIssue()] })
    ).rejects.toThrow();
  });

  it("paces sequential calls with interCallDelayMs and retries 429 RESOURCE_EXHAUSTED using retryDelay", async () => {
    const sleepCalls: number[] = [];
    let attempt = 0;
    const rateLimitProvider = functionModel({
      id: "test:rl-planner",
      respond: () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("429 RESOURCE_EXHAUSTED retryDelay: 12s");
        }
        return {
          content: JSON.stringify({
            safeToAutofix: true,
            reason: "clean",
            riskScore: 1,
            estimatedEffortMin: 5
          })
        };
      }
    });

    const planner = createOmegaPlanner({
      provider: rateLimitProvider,
      interCallDelayMs: 4_500,
      rateLimitMaxRetries: 2,
      sleep: (ms) => {
        sleepCalls.push(ms);
        return Promise.resolve();
      }
    });

    const result = await planner.planBatch({
      issues: [
        makeIssue({ issueKey: "SQ-RL-1" }),
        makeIssue({ issueKey: "SQ-RL-2" })
      ]
    });

    expect(result.approved).toHaveLength(2);
    expect(sleepCalls).toEqual([12_500, 4_500]);
  });
});

