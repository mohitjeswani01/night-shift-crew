import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { JsonlStepLogger } from "../src/logger.js";
import {
  buildDeterministicNarrative,
  buildDiscordWebhookMessage,
  escapeHtml,
  generateMorningReport,
  parseReportArgs,
  renderHtmlReport,
  renderMarkdownReport,
  resolveReportModelSpec,
  runReportCli,
  validateNarrativeAgainstFacts
} from "../src/reporter.js";
import type { RunFacts } from "../src/run-facts.js";
import type { CrewLogEvent } from "../src/types.js";

/**
 * FIXTURE RunFacts ONLY — real reports come only from real logs.
 */
function makeFixtureFacts(overrides: Partial<RunFacts> = {}): RunFacts {
  return {
    runId: "fixture-report-1",
    sourceLogPath: "/tmp/fixture-report-1.jsonl",
    startedAt: "2026-12-20T00:00:00.000Z",
    endedAt: "2026-12-20T02:00:00.000Z",
    totalSpanMs: 7_200_000,
    status: "finished",
    stopReason: "run_duration_elapsed",
    counts: {
      prsOpened: 1,
      gatesPassed: 1,
      gatesFailed: 0,
      rejected: 0,
      rejectedByReview: 0,
      skippedNeedsPermission: 0,
      failed: 0,
      skipped: 1,
      needsYou: 1,
      retries: 0,
      tirionCalls: 1,
      resumes: 0,
      staleLockTakeovers: 0,
      interruptions: 0,
      halts: 0
    },
    jobs: [
      {
        jobId: "j1",
        issueKey: "SQ-10",
        rule: "typescript:S1481",
        filePath: "src/foo.ts",
        branchName: "nightshift/fix-SQ-10",
        prNumber: 12,
        prUrl: "https://github.com/acme/widget/pull/12",
        gateStatus: "OK",
        outcome: "completed",
        retried: false,
        durationMs: 45_000
      }
    ],
    skippedIssues: [{ issueKey: "SQ-99", reason: "effort_exceeds_30min" }],
    needsYou: [
      {
        issueKey: "SQ-10",
        category: "approval",
        reason: "Gate OK <script>alert(1)</script>",
        prUrl: "https://github.com/acme/widget/pull/12"
      }
    ],
    crashTimeline: [],
    nightTimeline: [
      { timestamp: "2026-12-20T00:00:00.000Z", event: "run.started", label: "Run started" },
      { timestamp: "2026-12-20T00:05:00.000Z", event: "pr.completed", label: "SQ-10 PR #12" }
    ],
    whatWentWrong: [],
    gaps: [],
    maxGapMs: 0,
    heartbeats: { seen: 2, expected: 24, intervalSec: 300 },
    timeSplitMs: { working: 60_000, idle: 60_000, cooldown: 0 },
    meetsSixHourWindow: false,
    windowReasons: ["span 2.00h is under 6h"],
    ...overrides
  };
}

describe("Morning Reporter (Omega agent, validation, HTML/MD, webhook)", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-reporter-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("escapes untrusted HTML and prints 'nothing failed' only when truly clean", () => {
    expect(escapeHtml(`<script>"x"&'y'</script>`)).toBe(
      "&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;"
    );

    const facts = makeFixtureFacts();
    const narrative = buildDeterministicNarrative(facts);
    const html = renderHtmlReport(facts, narrative);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain("nothing failed");
    expect(html).toContain("Needs you");
    expect(html).toContain("https://github.com/acme/widget/pull/12");

    const md = renderMarkdownReport(facts, narrative);
    expect(md).toContain("nothing failed");
    expect(md).toContain("PR #12");

    const failedFacts = makeFixtureFacts({
      whatWentWrong: ["2026-12-20T01:00:00.000Z: SQ-2 failed"]
    });
    expect(renderMarkdownReport(failedFacts, narrative)).not.toContain("nothing failed");
    expect(renderHtmlReport(failedFacts, narrative)).not.toContain("nothing failed");
  });

  it("validates Omega LLM narratives strictly against RunFacts numbers and URLs", () => {
    const facts = makeFixtureFacts();
    expect(
      validateNarrativeAgainstFacts(
        {
          headline: "Opened 1 PR with 1 gate passed.",
          oneLiner: "Review https://github.com/acme/widget/pull/12 in the morning.",
          crashStory: "0 crashes."
        },
        facts
      ).valid
    ).toBe(true);

    expect(
      validateNarrativeAgainstFacts(
        {
          headline: "Opened 999 PRs overnight.",
          oneLiner: "All good.",
          crashStory: "None."
        },
        facts
      )
    ).toEqual({ valid: false, reason: "ungrounded_number: 999" });

    expect(
      validateNarrativeAgainstFacts(
        {
          headline: "Opened 1 PR.",
          oneLiner: "See https://evil.example/fake",
          crashStory: "None."
        },
        facts
      )
    ).toEqual({ valid: false, reason: "ungrounded_url: https://evil.example/fake" });
  });

  it("accepts grounded Omega output, falls back cleanly on hallucination/error, and logs non-fatal webhook failures", async () => {
    const root = makeRoot();
    const runsDir = join(root, "runs");
    const reportsDir = join(runsDir, "reports");
    const logger = new JsonlStepLogger({ runsDir, fileName: "rep.jsonl" });
    const facts = makeFixtureFacts();

    const goodModel = functionModel({
      id: "test:good-reporter",
      respond: () => ({
        content: JSON.stringify({
          headline: "Opened 1 PR and passed 1 gate.",
          oneLiner: "PR https://github.com/acme/widget/pull/12 awaits review.",
          crashStory: "0 crashes occurred."
        })
      })
    });

    const goodResult = await generateMorningReport({
      facts,
      reportsDir,
      provider: goodModel,
      logger,
      discordWebhookUrl: "https://discord.com/api/webhooks/1/abc",
      fetchFn: () => Promise.resolve(new Response(null, { status: 204 }))
    });
    expect(goodResult.usedFallback).toBe(false);
    expect(goodResult.webhookSent).toBe(true);

    const hallucinatingModel = functionModel({
      id: "test:bad-reporter",
      respond: () => ({
        content: JSON.stringify({
          headline: "Fixed 42 imaginary issues!",
          oneLiner: "Best night ever.",
          crashStory: "None."
        })
      })
    });

    const fallbackResult = await generateMorningReport({
      facts,
      reportsDir,
      provider: hallucinatingModel,
      logger,
      discordWebhookUrl: "https://discord.com/api/webhooks/1/abc",
      fetchFn: () => Promise.resolve(new Response("err", { status: 500 }))
    });
    expect(fallbackResult.usedFallback).toBe(true);
    expect(fallbackResult.fallbackReason).toContain("42");
    expect(fallbackResult.webhookSent).toBe(false);

    const events = readFileSync(logger.logFilePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as CrewLogEvent);
    expect(events.some((e) => e.event === "reporter.fallback")).toBe(true);
    expect(events.some((e) => e.event === "reporter.webhook_failed")).toBe(true);

    const msg = buildDiscordWebhookMessage(facts, fallbackResult.narrative);
    expect(msg.length).toBeLessThanOrEqual(1900);
    expect(msg).toContain("https://github.com/acme/widget/pull/12");
  });

  it("supports report CLI args and regenerates reports from fixture JSONL", async () => {
    expect(parseReportArgs(["--", "--run", "abc"])).toEqual({ runId: "abc" });
    expect(() => parseReportArgs(["--run"])).toThrow();
    expect(() => parseReportArgs(["--unknown"])).toThrow();

    const root = makeRoot();
    const runsDir = join(root, "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(runsDir, "fixture-cli.jsonl"),
      `${JSON.stringify({ timestamp: "2026-12-20T00:00:00.000Z", event: "run.started", runId: "fixture-cli" })}\n${JSON.stringify({ timestamp: "2026-12-20T00:05:00.000Z", event: "run.finished", runId: "fixture-cli", stopReason: "completed" })}\n`,
      "utf8"
    );

    const res = await runReportCli(["--run", "fixture-cli"], {
      NIGHT_CREW_RUNS_DIR: runsDir,
      NIGHT_CREW_STATE_DIR: join(root, "state")
    });
    expect(res.markdownPath).toContain("fixture-cli.md");
    expect(res.htmlPath).toContain("fixture-cli.html");
  });

  it("covers quiet/crash/failed narrative branches, unsafe URL stripping, Discord truncation, and LLM throws", async () => {
    const quietFacts = makeFixtureFacts({
      counts: {
        prsOpened: 0,
        gatesPassed: 0,
        gatesFailed: 0,
        rejected: 0,
        failed: 0,
        skipped: 2,
        needsYou: 0,
        retries: 0,
        tirionCalls: 0,
        resumes: 0,
        staleLockTakeovers: 0,
        interruptions: 0,
        halts: 0
      },
      jobs: [],
      skippedIssues: [],
      needsYou: [],
      nightTimeline: [],
      whatWentWrong: []
    });
    const quietNar = buildDeterministicNarrative(quietFacts);
    expect(quietNar.oneLiner).toContain("Quiet shift");
    expect(renderMarkdownReport(quietFacts, quietNar)).toContain("No remediation jobs ran.");
    expect(renderHtmlReport(quietFacts, quietNar)).toContain("No timeline events logged.");

    const crashFacts = makeFixtureFacts({
      counts: { ...makeFixtureFacts().counts, gatesPassed: 0, gatesFailed: 1, resumes: 1, retries: 1 },
      crashTimeline: [{ timestamp: "2026-12-20T01:00:00.000Z", event: "run.resumed", label: "Resumed SQ-10" }],
      jobs: [
        {
          jobId: "j-fail",
          issueKey: "SQ-BAD",
          gateStatus: "ERROR",
          outcome: "failed",
          retried: true,
          durationMs: 12_000,
          prUrl: "javascript:alert(1)"
        }
      ],
      needsYou: [{ issueKey: "SQ-BAD", category: "failed_job", reason: "gate failed", prUrl: "javascript:alert(1)" }]
    });
    const crashNar = buildDeterministicNarrative(crashFacts);
    expect(crashNar.oneLiner).toContain("Omega checkpoint");
    expect(crashNar.crashStory).toContain("Resumed SQ-10");
    const crashHtml = renderHtmlReport(crashFacts, crashNar);
    expect(crashHtml).not.toContain('href="javascript:');
    expect(crashHtml).toContain("retried");

    const hugeMsg = buildDiscordWebhookMessage(crashFacts, {
      ...crashNar,
      headline: "x".repeat(2500)
    });
    expect(hugeMsg.length).toBeLessThanOrEqual(1900);
    expect(hugeMsg.endsWith("...")).toBe(true);

    const root = makeRoot();
    const throwingModel = functionModel({
      id: "test:throw-reporter",
      respond: () => {
        throw new Error("provider outage");
      }
    });
    const thrownRes = await generateMorningReport({
      facts: quietFacts,
      reportsDir: join(root, "reports"),
      provider: throwingModel
    });
    expect(thrownRes.usedFallback).toBe(true);
    expect(thrownRes.fallbackReason).toContain("provider outage");

    expect(resolveReportModelSpec({ OMEGA_MODEL: "custom:m" })).toBe("custom:m");
    expect(resolveReportModelSpec({ GEMINI_API_KEY: "dummy" })).toBe("google:gemini-2.5-flash");
    expect(resolveReportModelSpec({ ANTHROPIC_API_KEY: "dummy" })).toBe("anthropic:claude-sonnet-4-5");
    expect(resolveReportModelSpec({ OPENAI_API_KEY: "dummy" })).toBe("openai:gpt-4o-mini");
    expect(resolveReportModelSpec({})).toBeUndefined();

    // Non-fatal webhook network rejection + NONE gate badge + default rule/file labels
    const noneFacts = makeFixtureFacts({
      jobs: [{ jobId: "jn", issueKey: "SQ-N", gateStatus: "NONE", outcome: "rejected", retried: false, durationMs: 1000 }],
      needsYou: [{ issueKey: "SQ-N", category: "failed_job", reason: "rejected" }]
    });
    const noneRes = await generateMorningReport({
      facts: noneFacts,
      reportsDir: join(root, "reports-none"),
      discordWebhookUrl: "https://discord.com/api/webhooks/1/abc",
      fetchFn: () => Promise.reject(new Error("webhook offline"))
    });
    expect(noneRes.webhookSent).toBe(false);
    expect(readFileSync(noneRes.htmlPath, "utf8")).toContain("#6b7280");

    // Linear URL & number extraction on trailing punctuation, bare "http", and 50k adversarial input
    const facts = makeFixtureFacts();
    expect(
      validateNarrativeAgainstFacts(
        {
          headline: "Opened 1 PR, http status ok, http:// bare, 1. done.",
          oneLiner: "See https://github.com/acme/widget/pull/12;.",
          crashStory: "0 crashes, span 2.00h."
        },
        facts
      ).valid
    ).toBe(true);

    const adversarialNar = {
      headline: `Opened 1 PR ${" ".repeat(25_000)} https://evil.example/${"a".repeat(25_000)}`,
      oneLiner: "Check 1.",
      crashStory: "0 crashes."
    };
    const advRes = validateNarrativeAgainstFacts(adversarialNar, facts);
    expect(advRes.valid).toBe(false);
    expect(advRes.reason).toContain("ungrounded_url:");
  });
});

