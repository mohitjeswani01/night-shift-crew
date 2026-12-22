import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearStopFile,
  hasStopFile,
  runStopCli,
  stopFilePath,
  writeStopFile
} from "../src/stop.js";
import { loadConfig, runNightCrew, type CrewLogEvent } from "../src/index.js";

describe("STOP kill switch", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-stop-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes, detects, clears STOP file and handles CLI entrypoint", () => {
    const root = makeRoot();
    expect(hasStopFile(root)).toBe(false);
    expect(clearStopFile(root)).toBe(false);

    const path = writeStopFile(root, "morning maintenance", () => new Date("2026-12-20T01:00:00.000Z"));
    expect(path).toBe(stopFilePath(root));
    expect(hasStopFile(root)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain("morning maintenance");

    expect(clearStopFile(root)).toBe(true);
    expect(existsSync(path)).toBe(false);

    const cliPath = runStopCli(["--", "operator", "pause"], {
      NIGHT_CREW_STATE_DIR: root
    });
    expect(cliPath).toBe(path);
    expect(readFileSync(path, "utf8")).toContain("operator pause");

    runStopCli([], { NIGHT_CREW_STATE_DIR: root });
    expect(readFileSync(path, "utf8")).toContain("requested via npm run stop");
  });

  it("clears stale STOP on startup and exits 0 gracefully when STOP appears while running", async () => {
    const root = makeRoot();
    const stateDir = join(root, "state");
    const runsDir = join(root, "runs");
    writeStopFile(stateDir, "stale from yesterday");

    const config = loadConfig({
      TARGET_REPO: "acme/widget",
      TARGET_REPO_DIR: join(root, "target"),
      TARGET_BASE_BRANCH: "main",
      SONAR_ORG: "acme",
      SONAR_TARGET_PROJECT_KEY: "acme_widget",
      SONAR_TOKEN: "sonar-tok",
      GITHUB_TOKEN: "gh-tok",
      NIGHT_CREW_STATE_DIR: stateDir,
      NIGHT_CREW_RUNS_DIR: runsDir,
      NIGHT_CREW_WORKSPACES_DIR: join(root, "workspaces"),
      RUN_DURATION_HOURS: "1",
      IDLE_POLL_SEC: "60",
      COOLDOWN_SEC: "0"
    });

    const summary = await runNightCrew({
      config,
      runId: "run-stop-switch",
      registerSignals: false,
      preflightFn: () => Promise.resolve({ passed: true, checks: [] }),
      fetchOpenPrsFn: () => Promise.resolve({ openCount: 0, issueKeys: new Set() }),
      scout: {
        role: "scout",
        discover: () => {
          // Simulate operator running `npm run stop` while crew is working.
          writeStopFile(stateDir, "stop now");
          return Promise.resolve({
            totalFetched: 0,
            skippedInLedger: 0,
            issues: [],
            scannedAt: new Date().toISOString()
          });
        },
        fetchIssueByKey: () => Promise.reject(new Error("unused")),
        fetchRuleDescription: () => Promise.resolve(undefined)
      },
      planner: {
        role: "planner",
        planBatch: () => Promise.resolve({ approved: [], skipped: [], needsYou: [] })
      }
    });

    expect(summary.status).toBe("finished");
    expect(summary.stopReason).toBe("stop_requested");
    expect(existsSync(join(stateDir, "runner.lock.json"))).toBe(false);

    const events = readFileSync(summary.logFilePath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as CrewLogEvent);
    expect(events.some((e) => e.event === "run.stop_file_cleared")).toBe(true);
    expect(events.some((e) => e.event === "run.stop_requested")).toBe(true);
  });
});

