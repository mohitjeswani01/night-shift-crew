import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonlStepLogger } from "../src/logger.js";
import type { RunLogEntry } from "../src/types.js";

describe("JsonlStepLogger", () => {
  const dirs: string[] = [];

  function makeTempRunsDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-logger-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes one timestamped JSONL line per step", () => {
    const runsDir = makeTempRunsDir();
    let tick = 0;
    const logger = new JsonlStepLogger({
      runsDir,
      fileName: "steps.jsonl",
      clock: () => new Date(Date.UTC(2026, 11, 18, 2, 0, tick++))
    });

    logger.logStep({
      jobId: "job-1",
      issueKey: "AX-101",
      step: "discovered",
      status: "started"
    });
    logger.logStep({
      jobId: "job-1",
      issueKey: "AX-101",
      step: "discovered",
      status: "completed",
      runId: "run-1",
      checkpointId: "cp-1"
    });

    const lines = readFileSync(logger.logFilePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as RunLogEntry);

    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      timestamp: "2026-12-18T02:00:00.000Z",
      jobId: "job-1",
      issueKey: "AX-101",
      step: "discovered",
      status: "started"
    });
    expect(lines[1]).toMatchObject({
      timestamp: "2026-12-18T02:00:01.000Z",
      step: "discovered",
      status: "completed",
      runId: "run-1",
      checkpointId: "cp-1"
    });
  });

  it("redacts secret keys, inline token patterns, explicit secrets, and circular refs", () => {
    const runsDir = makeTempRunsDir();
    const secret = "super-secret-value-987654";
    const logger = new JsonlStepLogger({
      runsDir,
      fileName: "redacted.jsonl",
      secretValues: [secret]
    });

    const circular: Record<string, unknown> = { ok: "value" };
    circular.self = circular;

    logger.logStep({
      jobId: "job-2",
      issueKey: "AX-202",
      step: "planned",
      status: "failed",
      detail: `Failed with Bearer abcdef123456 and sk-secret12345678 and ${secret}`,
      metadata: {
        SONAR_TOKEN: "sqp_abcdef1234567890",
        apiKey: "should-not-leak",
        nested: {
          password: "hidden",
          note: ["safe", `contains ${secret}`],
          circular
        }
      }
    });

    const raw = readFileSync(logger.logFilePath, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain("abcdef123456");
    expect(raw).not.toContain("sk-secret12345678");
    expect(raw).not.toContain("sqp_abcdef1234567890");
    expect(raw).not.toContain("should-not-leak");
    expect(raw).not.toContain("hidden");

    const parsed = JSON.parse(raw.trim()) as RunLogEntry;
    expect(parsed.detail).toBe(
      "Failed with [REDACTED] and [REDACTED] and [REDACTED]"
    );
    expect(parsed.metadata).toEqual({
      SONAR_TOKEN: "[REDACTED]",
      apiKey: "[REDACTED]",
      nested: {
        password: "[REDACTED]",
        note: ["safe", "contains [REDACTED]"],
        circular: {
          ok: "value",
          self: "[Circular]"
        }
      }
    });
  });

  it("collects and redacts secret-shaped environment variable values", () => {
    const runsDir = makeTempRunsDir();
    const envSecret = "env-secret-token-value-112233";
    const previous = process.env.CREW_TEST_API_TOKEN;
    process.env.CREW_TEST_API_TOKEN = envSecret;
    try {
      const logger = new JsonlStepLogger({
        runsDir,
        fileName: "env-redacted.jsonl"
      });
      logger.logEvent({
        event: "error",
        runId: "run-env",
        data: { message: `leaked ${envSecret}` }
      });
      const raw = readFileSync(logger.logFilePath, "utf8");
      expect(raw).not.toContain(envSecret);
      expect(raw).toContain("leaked [REDACTED]");
    } finally {
      if (previous === undefined) {
        delete process.env.CREW_TEST_API_TOKEN;
      } else {
        process.env.CREW_TEST_API_TOKEN = previous;
      }
    }
  });
});

