import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const runsDir = process.env.NIGHT_CREW_RUNS_DIR ?? "runs";
const stateDir = process.env.NIGHT_CREW_STATE_DIR ?? ".crew-state";
mkdirSync(runsDir, { recursive: true });
mkdirSync(stateDir, { recursive: true });

const markerPath = join(stateDir, "stub-phase.json");
const logPath = join(runsDir, "stub-plug-run.jsonl");

function writeEvent(obj) {
  appendFileSync(
    logPath,
    `${JSON.stringify({ timestamp: new Date().toISOString(), ...obj })}\n`,
    "utf8"
  );
}

const jobId = "job-stub-1";
const issueKey = "SQ-STUB-1";

if (!existsSync(markerPath)) {
  writeEvent({ event: "run.started", runId: "stub-run-1" });
  for (const step of ["discovered", "planned", "fixed"]) {
    writeEvent({ event: "job.step", jobId, issueKey, step, status: "started" });
    writeEvent({ event: "job.step", jobId, issueKey, step, status: "completed" });
  }
  writeFileSync(markerPath, JSON.stringify({ lastCompletedStep: "fixed" }), "utf8");
  writeEvent({ event: "job.step", jobId, issueKey, step: "verified", status: "started" });
  // Wait for parent plug-test to send SIGKILL.
  setInterval(() => {}, 1000);
} else {
  const state = JSON.parse(readFileSync(markerPath, "utf8"));
  writeEvent({ event: "run.started", runId: "stub-run-2" });
  writeEvent({
    event: "run.resumed",
    runId: "stub-run-2",
    jobId,
    issueKey,
    lastCompletedStep: state.lastCompletedStep,
    stepProgress: "step 3/6",
    skippedSteps: ["discovered", "planned", "fixed"]
  });
  for (const step of ["verified", "pr_opened", "reported"]) {
    writeEvent({ event: "job.step", jobId, issueKey, step, status: "started" });
    writeEvent({ event: "job.step", jobId, issueKey, step, status: "completed" });
  }
  writeEvent({
    event: "job.completed",
    runId: "stub-run-2",
    jobId,
    issueKey,
    outcome: "completed",
    gateStatus: "OK"
  });
  writeEvent({ event: "run.finished", runId: "stub-run-2", stopReason: "max_jobs_per_run_reached" });
}

