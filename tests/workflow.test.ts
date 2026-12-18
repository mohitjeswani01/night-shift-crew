import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  JOB_STEPS,
  JsonlStepLogger,
  createCrewWorkflowRunner,
  createDefaultStepHandlers,
  type CrewStepHandlers,
  type JobStep,
  type RunLogEntry
} from "../src/index.js";

describe("Omega crew workflow checkpoint and crash resume", () => {
  const dirs: string[] = [];

  function makeEnv(): { stateDir: string; runsDir: string } {
    const root = mkdtempSync(join(tmpdir(), "night-crew-wf-"));
    dirs.push(root);
    return {
      stateDir: join(root, "state"),
      runsDir: join(root, "runs")
    };
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs all six steps once and skips execution if already completed", async () => {
    const { stateDir, runsDir } = makeEnv();
    const logger = new JsonlStepLogger({ runsDir, fileName: "full.jsonl" });
    const counts: Record<JobStep, number> = {
      discovered: 0,
      planned: 0,
      fixed: 0,
      verified: 0,
      pr_opened: 0,
      reported: 0
    };

    const defaults = createDefaultStepHandlers();
    const handlers = Object.fromEntries(
      JOB_STEPS.map((step) => [
        step,
        (input: Parameters<typeof defaults.discovered>[0]) => {
          counts[step] += 1;
          return defaults[step](input);
        }
      ])
    ) as CrewStepHandlers;

    const runner = createCrewWorkflowRunner({ stateDir, logger, handlers });
    const first = await runner.runOrResumeJob({
      jobId: "job-full",
      issueKey: "SQ-10",
      branchName: "fix/sq-10"
    });

    expect(first.alreadyCompleted).toBe(false);
    expect(first.resumed).toBe(false);
    expect(first.state.status).toBe("completed");
    expect(first.state.completedSteps).toEqual([...JOB_STEPS]);
    expect(counts).toEqual({
      discovered: 1,
      planned: 1,
      fixed: 1,
      verified: 1,
      pr_opened: 1,
      reported: 1
    });

    const second = await runner.runOrResumeJob({
      jobId: "job-full",
      issueKey: "SQ-10",
      branchName: "fix/sq-10"
    });
    expect(second.alreadyCompleted).toBe(true);
    expect(counts).toEqual({
      discovered: 1,
      planned: 1,
      fixed: 1,
      verified: 1,
      pr_opened: 1,
      reported: 1
    });

    const state = await runner.getJobState("job-full");
    expect(state.status).toBe("completed");

    const logLines = readFileSync(logger.logFilePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as RunLogEntry);
    expect(logLines).toHaveLength(12);
  });

  it("resumes after a mid-run step failure without re-running completed steps", async () => {
    const { stateDir, runsDir } = makeEnv();
    const logger = new JsonlStepLogger({ runsDir, fileName: "crash.jsonl" });
    const calls: JobStep[] = [];
    let shouldCrashOnFixed = true;

    const defaults = createDefaultStepHandlers();
    const makeHandlers = (): CrewStepHandlers => ({
      discovered: (input) => {
        calls.push("discovered");
        return defaults.discovered(input);
      },
      planned: (input) => {
        calls.push("planned");
        return defaults.planned(input);
      },
      fixed: (input) => {
        calls.push("fixed");
        if (shouldCrashOnFixed) {
          throw new Error("simulated crash in fixed");
        }
        return defaults.fixed(input);
      },
      verified: (input) => {
        calls.push("verified");
        return defaults.verified(input);
      },
      pr_opened: (input) => {
        calls.push("pr_opened");
        return defaults.pr_opened(input);
      },
      reported: (input) => {
        calls.push("reported");
        return defaults.reported(input);
      }
    });

    const crashedRunner = createCrewWorkflowRunner({
      stateDir,
      logger,
      handlers: makeHandlers()
    });
    const failedRun = await crashedRunner.runOrResumeJob({
      jobId: "job-crash",
      issueKey: "SQ-99",
      branchName: "fix/sq-99"
    });

    expect(failedRun.state.status).toBe("failed");
    expect(failedRun.state.completedSteps).toEqual(["discovered", "planned"]);
    expect(failedRun.state.nextStep).toBe("fixed");
    expect(calls).toEqual(["discovered", "planned", "fixed"]);

    // Simulate a new process starting up after fixing the transient failure.
    shouldCrashOnFixed = false;
    const resumedRunner = createCrewWorkflowRunner({
      stateDir,
      logger,
      handlers: makeHandlers()
    });
    const resumedRun = await resumedRunner.runOrResumeJob({
      jobId: "job-crash",
      issueKey: "SQ-99",
      branchName: "fix/sq-99"
    });

    expect(resumedRun.resumed).toBe(true);
    expect(resumedRun.alreadyCompleted).toBe(false);
    expect(resumedRun.state.status).toBe("completed");
    expect(resumedRun.state.completedSteps).toEqual([...JOB_STEPS]);

    // discovered and planned were NEVER executed again after resume.
    expect(calls).toEqual([
      "discovered",
      "planned",
      "fixed",
      "fixed",
      "verified",
      "pr_opened",
      "reported"
    ]);
  });

  it("resumes an interrupted run (running marker left in FileWorkflowRunStore) without repeating completed steps", async () => {
    const { stateDir, runsDir } = makeEnv();
    const logger = new JsonlStepLogger({ runsDir, fileName: "interrupted.jsonl" });
    const calls: JobStep[] = [];
    const defaults = createDefaultStepHandlers();

    const firstRunner = createCrewWorkflowRunner({
      stateDir,
      logger,
      handlers: {
        discovered: (input) => {
          calls.push("discovered");
          return defaults.discovered(input);
        },
        planned: (input) => {
          calls.push("planned");
          return defaults.planned(input);
        },
        fixed: () => {
          calls.push("fixed");
          throw new Error("interrupted");
        },
        verified: (input) => {
          calls.push("verified");
          return defaults.verified(input);
        },
        pr_opened: (input) => {
          calls.push("pr_opened");
          return defaults.pr_opened(input);
        },
        reported: (input) => {
          calls.push("reported");
          return defaults.reported(input);
        }
      }
    });

    await firstRunner.runOrResumeJob({
      jobId: "job-kill",
      issueKey: "SQ-77",
      branchName: "fix/sq-77"
    });

    // Mark the persisted run as if a hard kill left the in-flight running token and an after_superstep checkpoint.
    const [stored] = await firstRunner.store.listByThread("job-job-kill", {
      limit: 1
    });
    expect(stored).toBeDefined();
    if (!stored) {
      throw new Error("Expected stored run");
    }
    const lastAfterSuperstep = stored.run.checkpoints.findLast(
      (cp) => cp.phase === "after_superstep"
    );
    expect(lastAfterSuperstep).toBeDefined();
    if (!lastAfterSuperstep) {
      throw new Error("Expected after_superstep checkpoint");
    }

    await firstRunner.store.save({
      workflow: stored.workflow,
      input: stored.input,
      run: {
        ...stored.run,
        checkpoints: [lastAfterSuperstep]
      },
      createdAt: stored.createdAt,
      metadata: {
        threadId: "job-job-kill",
        workflowCheckpointRunning: "simulated-killed-token"
      }
    });

    const resumedRunner = createCrewWorkflowRunner({
      stateDir,
      logger,
      handlers: {
        discovered: (input) => {
          calls.push("discovered");
          return defaults.discovered(input);
        },
        planned: (input) => {
          calls.push("planned");
          return defaults.planned(input);
        },
        fixed: (input) => {
          calls.push("fixed");
          return defaults.fixed(input);
        },
        verified: (input) => {
          calls.push("verified");
          return defaults.verified(input);
        },
        pr_opened: (input) => {
          calls.push("pr_opened");
          return defaults.pr_opened(input);
        },
        reported: (input) => {
          calls.push("reported");
          return defaults.reported(input);
        }
      }
    });

    const resumed = await resumedRunner.runOrResumeJob({
      jobId: "job-kill",
      issueKey: "SQ-77",
      branchName: "fix/sq-77"
    });

    expect(resumed.resumed).toBe(true);
    expect(resumed.state.status).toBe("completed");
    expect(calls).toEqual([
      "discovered",
      "planned",
      "fixed",
      "fixed",
      "verified",
      "pr_opened",
      "reported"
    ]);
  });

  it("throws when querying state for an unknown job", async () => {
    const { stateDir, runsDir } = makeEnv();
    const logger = new JsonlStepLogger({ runsDir, fileName: "err.jsonl" });
    const runner = createCrewWorkflowRunner({ stateDir, logger });
    await expect(runner.getJobState("does-not-exist")).rejects.toThrow(
      "Unknown job: does-not-exist"
    );
  });
});

