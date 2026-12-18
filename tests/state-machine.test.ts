import { describe, expect, it } from "vitest";
import {
  InvalidStepTransitionError,
  JOB_STEPS,
  assertTransition,
  buildDerivedJobState,
  canTransition,
  deriveJobProgress,
  getNextStep,
  isValidJobStep,
  type JobMetadata
} from "../src/index.js";

describe("job state machine", () => {
  it("validates step names and sequential transitions across all six steps", () => {
    expect(JOB_STEPS).toEqual([
      "discovered",
      "planned",
      "fixed",
      "verified",
      "pr_opened",
      "reported"
    ]);
    expect(isValidJobStep("fixed")).toBe(true);
    expect(isValidJobStep("unknown")).toBe(false);
    expect(isValidJobStep(123)).toBe(false);

    let current = null as (typeof JOB_STEPS)[number] | null;
    for (const expectedNext of JOB_STEPS) {
      expect(getNextStep(current)).toBe(expectedNext);
      expect(canTransition(current, expectedNext)).toBe(true);
      expect(() => {
        assertTransition(current, expectedNext);
      }).not.toThrow();
      current = expectedNext;
    }

    expect(getNextStep("reported")).toBeNull();
    expect(canTransition(null, "fixed")).toBe(false);
    expect(() => {
      assertTransition("discovered", "verified");
    }).toThrow(InvalidStepTransitionError);
  });

  it("derives progress strictly from Omega checkpoint completedNodeIds", () => {
    expect(deriveJobProgress([])).toEqual({
      currentStep: null,
      nextStep: "discovered",
      completedSteps: [],
      status: "pending"
    });

    expect(deriveJobProgress(["input", "discovered", "planned"])).toEqual({
      currentStep: "planned",
      nextStep: "fixed",
      completedSteps: ["discovered", "planned"],
      status: "in_progress"
    });

    expect(
      deriveJobProgress(["input", "discovered", "planned"], "failed")
    ).toEqual({
      currentStep: "planned",
      nextStep: "fixed",
      completedSteps: ["discovered", "planned"],
      status: "failed"
    });

    expect(deriveJobProgress(["input"], "waiting")).toEqual({
      currentStep: null,
      nextStep: "discovered",
      completedSteps: [],
      status: "in_progress"
    });

    expect(
      deriveJobProgress(["input", ...JOB_STEPS, "final"], "succeeded")
    ).toEqual({
      currentStep: "reported",
      nextStep: null,
      completedSteps: [...JOB_STEPS],
      status: "completed"
    });
  });

  it("builds derived job state attached to thin job metadata", () => {
    const metadata: JobMetadata = {
      jobId: "job-1",
      issueKey: "AY-1",
      branchName: "fix/ay-1",
      threadId: "job-job-1",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z"
    };

    const derived = buildDerivedJobState(metadata, ["discovered"], "waiting");
    expect(derived.metadata).toBe(metadata);
    expect(derived.currentStep).toBe("discovered");
    expect(derived.nextStep).toBe("planned");
    expect(derived.status).toBe("in_progress");
  });
});

