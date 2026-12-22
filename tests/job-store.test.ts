import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileWorkflowRunStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import { JobStore, writeFileAtomic } from "../src/job-store.js";

describe("JobStore and atomic persistence", () => {
  const dirs: string[] = [];

  function makeStateDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-store-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes atomically without leaving leftover temp files", () => {
    const dir = makeStateDir();
    const target = join(dir, "nested", "data.json");

    writeFileAtomic(target, '{"ok":1}\n');
    writeFileAtomic(target, '{"ok":2}\n');

    expect(readFileSync(target, "utf8")).toBe('{"ok":2}\n');
    const files = readdirSync(join(dir, "nested"));
    expect(files).toEqual(["data.json"]);
  });

  it("cleans up temp file when rename fails over a directory", () => {
    const dir = makeStateDir();
    const blockerDir = join(dir, "existing-dir");
    mkdtempSync(join(dir, "existing-dir-sub"));
    // Create a non-empty directory at target path so renameSync fails.
    const nested = join(blockerDir, "child");
    writeFileAtomic(nested, "hold");

    expect(() => {
      writeFileAtomic(blockerDir, "fail");
    }).toThrow();

    const leftoverTmp = readdirSync(dir).filter((f) => f.startsWith(".tmp-"));
    expect(leftoverTmp).toEqual([]);
  });

  it("persists thin metadata only, updates idempotently, and survives simulated crash/reload", async () => {
    const dir = makeStateDir();
    let clockTick = 0;
    const store1 = new JobStore(
      dir,
      () => new Date(Date.UTC(2026, 11, 18, 1, 0, clockTick++))
    );

    expect(store1.list()).toEqual([]);

    const created = store1.upsert({
      jobId: "job-1",
      issueKey: "SONAR-42",
      branchName: "fix/sonar-42"
    });
    expect(created.threadId).toBe("job-job-1");

    const updatedSame = store1.upsert({
      jobId: "job-1",
      issueKey: "SONAR-42",
      branchName: "fix/sonar-42-v2"
    });
    expect(updatedSame.createdAt).toBe(created.createdAt);
    expect(updatedSame.branchName).toBe("fix/sonar-42-v2");

    store1.updatePointers("job-1", { runId: "run-9", checkpointId: "cp-2", retryCount: 1 });
    expect(store1.get("job-1")?.retryCount).toBe(1);

    // Confirm no duplicated step completion fields are persisted in jobs.json.
    const rawDisk = JSON.parse(readFileSync(store1.filePath, "utf8")) as {
      jobs: Record<string, unknown>[];
    };
    expect(rawDisk.jobs[0]).not.toHaveProperty("completedSteps");
    expect(rawDisk.jobs[0]).not.toHaveProperty("currentStep");

    // Simulate process restart: new JobStore + FileWorkflowRunStore read from disk.
    const omegaStore = new FileWorkflowRunStore(join(dir, "workflow-runs.json"));
    await omegaStore.save({
      workflow: {
        id: "tech-debt-night-crew",
        name: "Tech Debt Night Crew",
        nodes: [],
        edges: []
      },
      input: { input: { jobId: "job-1" } },
      run: {
        id: "run-9",
        workflowId: "tech-debt-night-crew",
        traceId: "trace-9",
        status: "failed",
        startedAt: "2026-12-18T01:00:00.000Z",
        endedAt: "2026-12-18T01:00:02.000Z",
        supersteps: 2,
        output: null,
        steps: [],
        checkpoints: [
          {
            id: "cp-2",
            phase: "after_superstep",
            superstep: 1,
            createdAt: "2026-12-18T01:00:02.000Z",
            completedNodeIds: ["input", "discovered", "planned"],
            scheduledNodeIds: ["fixed"],
            matchedEdgeIds: [],
            nextNodeIds: ["fixed"],
            state: {}
          }
        ]
      },
      metadata: { threadId: "job-job-1" }
    });

    const store2 = new JobStore(dir);
    expect(store2.getByIssueKey("SONAR-42")?.runId).toBe("run-9");
    const loadedRun = await omegaStore.get("run-9");
    const derived = store2.deriveState("job-1", loadedRun);

    expect(derived.currentStep).toBe("planned");
    expect(derived.nextStep).toBe("fixed");
    expect(derived.completedSteps).toEqual(["discovered", "planned"]);
    expect(derived.status).toBe("failed");
  });

  it("throws clear errors for unknown jobs or corrupt store files", () => {
    const dir = makeStateDir();
    const store = new JobStore(dir);

    expect(() => store.updatePointers("missing", { runId: "r1" })).toThrow(
      "Unknown job: missing"
    );
    expect(() => store.deriveState("missing", undefined)).toThrow(
      "Unknown job: missing"
    );

    expect(existsSync(store.filePath)).toBe(false);
    writeFileSync(store.filePath, '{"version":1,"jobs":"bad"}\n', "utf8");
    expect(() => store.list()).toThrow("Corrupt job store file");
  });
});

