import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { isValidJobStep } from "./state-machine.js";
import type { JobStep } from "./types.js";

export type PlugKillWhen = "started" | "completed";

export interface PlugTestArgs {
  readonly killAt: JobStep;
  readonly killWhen: PlugKillWhen;
  readonly timeoutMin: number;
  /**
   * Automated-test-only flag that swaps in a stub runner.
   * NEVER use `--stub` for the real pull-the-plug proof.
   */
  readonly stub: boolean;
}

export interface PlugTestEvaluation {
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly evidenceLines: readonly string[];
  readonly resumedLine?: string;
  readonly preKillCompletedSteps: readonly string[];
  readonly duplicateCompletions: readonly string[];
  readonly repeatedPreKillSteps: readonly string[];
}

export interface RunPlugTestOptions {
  readonly args: PlugTestArgs;
  readonly runsDir: string;
  readonly command?: string;
  readonly commandArgs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly pollIntervalMs?: number;
}

type LogObj = Readonly<Record<string, unknown>>;

export function parsePlugTestArgs(argv: readonly string[]): PlugTestArgs {
  let killAt: JobStep = "verified";
  let killWhen: PlugKillWhen = "started";
  let timeoutMin = 5;
  let stub = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      continue;
    }
    if (token === "--stub") {
      stub = true;
    } else if (token === "--kill-at") {
      const next = argv[i + 1];
      if (!next || !isValidJobStep(next)) {
        throw new Error(`--kill-at must be one of the 6 job steps (got "${next ?? ""}")`);
      }
      killAt = next;
      i += 1;
    } else if (token === "--kill-when") {
      const next = argv[i + 1];
      if (next !== "started" && next !== "completed") {
        throw new Error('--kill-when must be "started" or "completed"');
      }
      killWhen = next;
      i += 1;
    } else if (token === "--timeout-min") {
      const num = Number(argv[i + 1]);
      if (!Number.isFinite(num) || num <= 0) {
        throw new Error("--timeout-min must be a positive number");
      }
      timeoutMin = num;
      i += 1;
    } else {
      throw new Error(`Unknown plug-test option: ${token ?? ""}`);
    }
  }

  return { killAt, killWhen, timeoutMin, stub };
}

function readJsonlFromDir(runsDir: string, knownFiles: ReadonlySet<string>): LogObj[] {
  if (!existsSync(runsDir)) {
    return [];
  }
  const files = readdirSync(runsDir)
    .filter((f) => f.endsWith(".jsonl") && !knownFiles.has(f))
    .sort((a, b) => a.localeCompare(b));
  const records: LogObj[] = [];
  for (const file of files) {
    const raw = readFileSync(join(runsDir, file), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          records.push(parsed as LogObj);
        }
      } catch {
        // Ignore partial line truncated by SIGKILL.
      }
    }
  }
  return records;
}

/**
 * Evaluate combined JSONL records from a kill-and-resume run for strict crash-safety proofs.
 */
export function evaluatePlugTestLogs(
  records: readonly LogObj[],
  target: { readonly killAt: JobStep; readonly killWhen: PlugKillWhen }
): PlugTestEvaluation {
  const completionCounts = new Map<string, number>();
  const preKillCompleted = new Set<string>();
  const repeatedPreKill: string[] = [];
  const evidenceLines: string[] = [];
  let sawResumed = false;
  let resumedLine: string | undefined;
  let sawJobCompleted = false;

  for (const rec of records) {
    const event = typeof rec.event === "string" ? rec.event : "";
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : "";

    if (event === "run.resumed") {
      sawResumed = true;
      const stepProgress =
        typeof rec.stepProgress === "string" ? rec.stepProgress : "unknown";
      const lastStep =
        typeof rec.lastCompletedStep === "string"
          ? rec.lastCompletedStep
          : "none";
      const issueKey = typeof rec.issueKey === "string" ? rec.issueKey : "";
      resumedLine = `[${ts}] run.resumed issueKey=${issueKey} lastCompletedStep=${lastStep} (${stepProgress})`;
      evidenceLines.push(resumedLine);
      continue;
    }

    if (event === "job.completed") {
      sawJobCompleted = true;
      const outcome = typeof rec.outcome === "string" ? rec.outcome : "";
      const issueKey = typeof rec.issueKey === "string" ? rec.issueKey : "";
      evidenceLines.push(`[${ts}] job.completed issueKey=${issueKey} outcome=${outcome}`);
      continue;
    }

    if (event === "job.step") {
      const jobId = typeof rec.jobId === "string" ? rec.jobId : "";
      const step = typeof rec.step === "string" ? rec.step : "";
      const status = typeof rec.status === "string" ? rec.status : "";
      const key = `${jobId}:${step}`;

      if (status === "completed") {
        completionCounts.set(key, (completionCounts.get(key) ?? 0) + 1);
        if (!sawResumed) {
          preKillCompleted.add(key);
        }
        evidenceLines.push(`[${ts}] job.step ${key} completed`);
      } else if (status === "started" && sawResumed && preKillCompleted.has(key)) {
        repeatedPreKill.push(key);
        evidenceLines.push(`[${ts}] REPEAT_AFTER_RESUME ${key} started`);
      }
    }
  }

  const duplicateCompletions = [...completionCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key, count]) => `${key} (x${String(count)})`);

  const reasons: string[] = [];
  if (!sawResumed) {
    reasons.push("Missing run.resumed event after restart");
  }
  if (duplicateCompletions.length > 0) {
    reasons.push(`Duplicate completed steps: ${duplicateCompletions.join(", ")}`);
  }
  if (repeatedPreKill.length > 0) {
    reasons.push(`Pre-kill completed steps re-executed: ${repeatedPreKill.join(", ")}`);
  }
  if (!sawJobCompleted) {
    reasons.push("Missing job.completed event after restart");
  }

  evidenceLines.unshift(
    `target: kill when step=${target.killAt} status=${target.killWhen}`
  );

  return {
    passed: reasons.length === 0,
    reasons,
    evidenceLines,
    ...(resumedLine !== undefined ? { resumedLine } : {}),
    preKillCompletedSteps: [...preKillCompleted],
    duplicateCompletions,
    repeatedPreKillSteps: repeatedPreKill
  };
}

export function formatPlugTestEvidenceBlock(result: PlugTestEvaluation): string {
  const border = "============================================================";
  const lines = [
    border,
    `PULL-THE-PLUG TEST EVIDENCE: ${result.passed ? "PASS" : "FAIL"}`,
    border,
    ...result.evidenceLines,
    ...(result.reasons.length > 0
      ? ["Failure reasons:", ...result.reasons.map((r) => `- ${r}`)]
      : [
          `Pre-kill steps skipped on resume: ${String(result.preKillCompletedSteps.length)}`,
          "Duplicate (jobId, step) completions: 0"
        ]),
    border
  ];
  return lines.join("\n");
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  pollIntervalMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return false;
}

/**
 * Spawn the runner with `--max-jobs 1`, SIGKILL at the target step/status,
 * restart it, wait for resume + completion, and verify crash-safety invariants.
 */
export async function runPlugTest(
  options: RunPlugTestOptions
): Promise<PlugTestEvaluation> {
  const command = options.command ?? process.execPath;
  const commandArgs =
    options.commandArgs ?? [resolve("dist/runner.js"), "--max-jobs", "1"];
  const env = options.env ?? process.env;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const timeoutMs = options.args.timeoutMin * 60_000;

  const preexisting = new Set(
    existsSync(options.runsDir)
      ? readdirSync(options.runsDir).filter((f) => f.endsWith(".jsonl"))
      : []
  );

  // Attempt 1: spawn and SIGKILL when target step reaches target status.
  const child1 = spawn(command, [...commandArgs], { env, stdio: "inherit" });
  const hitKillPoint = await waitForCondition(
    () => {
      const records = readJsonlFromDir(options.runsDir, preexisting);
      return records.some(
        (r) =>
          r.event === "job.step" &&
          r.step === options.args.killAt &&
          r.status === options.args.killWhen
      );
    },
    timeoutMs,
    pollIntervalMs
  );
  if (!hitKillPoint) {
    child1.kill("SIGKILL");
    return {
      passed: false,
      reasons: [
        `Timed out waiting for step "${options.args.killAt}" (${options.args.killWhen})`
      ],
      evidenceLines: [],
      preKillCompletedSteps: [],
      duplicateCompletions: [],
      repeatedPreKillSteps: []
    };
  }

  child1.kill("SIGKILL");
  await new Promise<void>((res) => {
    child1.once("exit", () => {
      res();
    });
  });

  // Attempt 2: restart runner and wait for resume + completion.
  const child2 = spawn(command, [...commandArgs], { env, stdio: "inherit" });
  await new Promise<void>((res) => {
    const timer = setTimeout(() => {
      child2.kill("SIGKILL");
      res();
    }, timeoutMs);
    child2.once("exit", () => {
      clearTimeout(timer);
      res();
    });
  });

  const combinedRecords = readJsonlFromDir(options.runsDir, preexisting);
  return evaluatePlugTestLogs(combinedRecords, {
    killAt: options.args.killAt,
    killWhen: options.args.killWhen
  });
}

const currentFile = fileURLToPath(import.meta.url);
if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === currentFile
) {
  const args = parsePlugTestArgs(process.argv.slice(2));
  const config = loadConfig();
  const cmdArgs = args.stub
    ? [resolve("tests/fixtures/plug-runner-stub.mjs"), "--max-jobs", "1"]
    : [resolve("dist/runner.js"), "--max-jobs", "1"];

  runPlugTest({
    args,
    runsDir: config.runsDir,
    commandArgs: cmdArgs
  })
    .then((result) => {
      process.stdout.write(`${formatPlugTestEvidenceBlock(result)}\n`);
      process.exitCode = result.passed ? 0 : 1;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`
      );
      process.exitCode = 1;
    });
}

