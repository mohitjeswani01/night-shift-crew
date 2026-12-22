import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { WorkflowRunRecord } from "@future-agi/omega-core";
import type { ReviewDecision } from "./agents/reviewer.js";
import { buildDerivedJobState } from "./state-machine.js";
import type { DerivedJobState, JobMetadata } from "./types.js";

export interface CreateJobInput {
  readonly jobId: string;
  readonly issueKey: string;
  readonly branchName: string;
  readonly threadId?: string;
}

export interface JobPointerUpdate {
  readonly runId?: string;
  readonly checkpointId?: string;
  readonly retryCount?: number;
  readonly reviewDecision?: ReviewDecision;
}

interface JobStoreFile {
  readonly version: 1;
  readonly jobs: readonly JobMetadata[];
}

/**
 * Write contents atomically via a sibling temp file, fsync, and rename.
 */
export function writeFileAtomic(filePath: string, contents: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.tmp-${String(process.pid)}-${randomUUID()}`);
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, "w", 0o600);
    writeSync(fd, contents, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error while cleaning up failed atomic write.
      }
    }
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // Ignore cleanup failure; rethrow original error.
    }
    throw error;
  }
}

/**
 * Thin metadata-only job store.
 * Step completion lives in Omega's FileWorkflowRunStore; this file holds only
 * job identifiers, branch names, and Omega run/checkpoint pointers.
 */
export class JobStore {
  readonly filePath: string;
  private readonly clock: () => Date;

  constructor(stateDir: string, clock: () => Date = () => new Date()) {
    this.filePath = join(stateDir, "jobs.json");
    this.clock = clock;
  }

  list(): JobMetadata[] {
    return [...this.readAll()];
  }

  get(jobId: string): JobMetadata | undefined {
    return this.readAll().find((job) => job.jobId === jobId);
  }

  getByIssueKey(issueKey: string): JobMetadata | undefined {
    return this.readAll().find((job) => job.issueKey === issueKey);
  }

  upsert(input: CreateJobInput): JobMetadata {
    const jobs = this.readAll();
    const now = this.clock().toISOString();
    const existingIndex = jobs.findIndex(
      (job) => job.jobId === input.jobId || job.issueKey === input.issueKey
    );

    if (existingIndex !== -1) {
      const existing = jobs[existingIndex];
      if (!existing) {
        throw new Error(`Missing job at index ${String(existingIndex)}`);
      }
      const updated: JobMetadata = {
        ...existing,
        branchName: input.branchName,
        updatedAt: now
      };
      jobs[existingIndex] = updated;
      this.writeAll(jobs);
      return updated;
    }

    const created: JobMetadata = {
      jobId: input.jobId,
      issueKey: input.issueKey,
      branchName: input.branchName,
      threadId: input.threadId ?? `job-${input.jobId}`,
      createdAt: now,
      updatedAt: now
    };
    jobs.push(created);
    this.writeAll(jobs);
    return created;
  }

  updatePointers(jobId: string, pointers: JobPointerUpdate): JobMetadata {
    const jobs = this.readAll();
    const index = jobs.findIndex((job) => job.jobId === jobId);
    if (index === -1) {
      throw new Error(`Unknown job: ${jobId}`);
    }
    const existing = jobs[index];
    if (!existing) {
      throw new Error(`Unknown job: ${jobId}`);
    }
    const updated: JobMetadata = {
      ...existing,
      ...(pointers.runId !== undefined ? { runId: pointers.runId } : {}),
      ...(pointers.checkpointId !== undefined
        ? { checkpointId: pointers.checkpointId }
        : {}),
      ...(pointers.retryCount !== undefined
        ? { retryCount: pointers.retryCount }
        : {}),
      ...(pointers.reviewDecision !== undefined
        ? { reviewDecision: pointers.reviewDecision }
        : {}),
      updatedAt: this.clock().toISOString()
    };
    jobs[index] = updated;
    this.writeAll(jobs);
    return updated;
  }

  deriveState(
    jobId: string,
    runRecord: WorkflowRunRecord | undefined
  ): DerivedJobState {
    const metadata = this.get(jobId);
    if (!metadata) {
      throw new Error(`Unknown job: ${jobId}`);
    }
    const latestCheckpoint = runRecord?.run.checkpoints.at(-1);
    const completedNodeIds = latestCheckpoint?.completedNodeIds ?? [];
    return buildDerivedJobState(metadata, completedNodeIds, runRecord?.status);
  }

  private readAll(): JobMetadata[] {
    if (!existsSync(this.filePath)) {
      return [];
    }
    const raw = readFileSync(this.filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("jobs" in parsed) ||
      !Array.isArray(parsed.jobs)
    ) {
      throw new Error(`Corrupt job store file: ${this.filePath}`);
    }
    return [...(parsed.jobs as readonly JobMetadata[])];
  }

  private writeAll(jobs: readonly JobMetadata[]): void {
    const payload: JobStoreFile = { version: 1, jobs };
    writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }
}

