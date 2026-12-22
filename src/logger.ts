import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  CrewLogEvent,
  CrewLogEventType,
  JobStep,
  RunLogEntry,
  StepLogStatus
} from "./types.js";

const REDACTED = "[REDACTED]";
const SECRET_KEY_PATTERN =
  /^(?:.*[_-])?(?:token|secret|password|passwd|api[-_]?key|auth(?:orization)?|credential|private[-_]?key)$/i;
const INLINE_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|sqp|squ|sqa|xox[baprs])-[A-Za-z0-9_-]{8,}/g,
  /\b(?:sqp|squ|sqa)_[A-Za-z0-9]{8,}/g
];

export interface JsonlLoggerOptions {
  readonly runsDir: string;
  readonly fileName?: string;
  readonly clock?: () => Date;
  readonly secretValues?: readonly string[];
}

export interface StepLogInput {
  readonly jobId: string;
  readonly issueKey: string;
  readonly step: JobStep;
  readonly status: StepLogStatus;
  readonly durationMs?: number;
  readonly runId?: string;
  readonly checkpointId?: string;
  readonly detail?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface EventLogInput {
  readonly event: CrewLogEventType;
  readonly runId: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

function redactString(value: string, secrets: readonly string[]): string {
  let sanitized = value;
  for (const pattern of INLINE_SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, REDACTED);
  }
  for (const secret of secrets) {
    if (secret.length >= 6 && sanitized.includes(secret)) {
      sanitized = sanitized.split(secret).join(REDACTED);
    }
  }
  return sanitized;
}

function sanitizeValue(
  value: unknown,
  secrets: readonly string[],
  seen = new WeakSet<object>()
): unknown {
  if (typeof value === "string") {
    return redactString(value, secrets);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, secrets, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      out[key] = REDACTED;
    } else {
      out[key] = sanitizeValue(entry, secrets, seen);
    }
  }
  return out;
}

function collectEnvSecrets(env: NodeJS.ProcessEnv): string[] {
  const values: string[] = [];
  for (const [key, val] of Object.entries(env)) {
    if (val && SECRET_KEY_PATTERN.test(key)) {
      values.push(val);
    }
  }
  return values;
}

/**
 * Timestamped JSONL logger writing one line per step or run lifecycle event into runs/.
 */
export class JsonlStepLogger {
  readonly logFilePath: string;
  private readonly clock: () => Date;
  private readonly secrets: readonly string[];

  constructor(options: JsonlLoggerOptions) {
    this.clock = options.clock ?? (() => new Date());
    const fileName =
      options.fileName ?? `${this.clock().toISOString().slice(0, 10)}.jsonl`;
    mkdirSync(options.runsDir, { recursive: true });
    this.logFilePath = join(options.runsDir, fileName);
    this.secrets = [
      ...collectEnvSecrets(process.env),
      ...(options.secretValues ?? [])
    ];
  }

  logStep(input: StepLogInput): RunLogEntry {
    const rawEntry: RunLogEntry = {
      timestamp: this.clock().toISOString(),
      event: "job.step",
      jobId: input.jobId,
      issueKey: input.issueKey,
      step: input.step,
      status: input.status,
      ...(input.durationMs !== undefined
        ? { durationMs: input.durationMs }
        : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.checkpointId !== undefined
        ? { checkpointId: input.checkpointId }
        : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    };

    const sanitized = sanitizeValue(rawEntry, this.secrets) as RunLogEntry;
    appendFileSync(this.logFilePath, `${JSON.stringify(sanitized)}\n`, "utf8");
    return sanitized;
  }

  logEvent(input: EventLogInput): CrewLogEvent {
    const rawEvent: CrewLogEvent = {
      ...(input.data ?? {}),
      timestamp: this.clock().toISOString(),
      event: input.event,
      runId: input.runId
    };

    const sanitized = sanitizeValue(rawEvent, this.secrets) as CrewLogEvent;
    appendFileSync(this.logFilePath, `${JSON.stringify(sanitized)}\n`, "utf8");
    return sanitized;
  }
}
