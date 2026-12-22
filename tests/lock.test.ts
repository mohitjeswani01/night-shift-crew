import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LockHeldError,
  acquireRunnerLock,
  defaultIsPidAlive,
  refreshRunnerLock,
  releaseRunnerLock
} from "../src/lock.js";

describe("single-instance runner lock", () => {
  const dirs: string[] = [];

  function makeStateDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-lock-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acquires, refreshes, and releases a lock owned by current run", () => {
    const stateDir = makeStateDir();
    let nowMs = Date.parse("2026-12-20T01:00:00.000Z");

    const acquired = acquireRunnerLock({
      stateDir,
      runId: "run-1",
      pid: 12345,
      hostname: "host-a",
      clock: () => new Date(nowMs)
    });

    expect(acquired.staleTakenOver).toBeUndefined();
    expect(acquired.record).toEqual({
      pid: 12345,
      hostname: "host-a",
      startedAt: "2026-12-20T01:00:00.000Z",
      refreshedAt: "2026-12-20T01:00:00.000Z",
      runId: "run-1"
    });

    nowMs += 300_000;
    expect(
      refreshRunnerLock(acquired.lockFilePath, "run-1", 12345, () => new Date(nowMs))
    ).toBe(true);
    expect(
      refreshRunnerLock(acquired.lockFilePath, "run-1")
    ).toBe(false);
    expect(
      refreshRunnerLock(acquired.lockFilePath, "other-run", 12345)
    ).toBe(false);

    const parsed = JSON.parse(
      readFileSync(acquired.lockFilePath, "utf8")
    ) as { refreshedAt: string };
    expect(parsed.refreshedAt).toBe("2026-12-20T01:05:00.000Z");

    expect(releaseRunnerLock(acquired.lockFilePath, "other-run", 12345)).toBe(false);
    expect(releaseRunnerLock(acquired.lockFilePath, "run-1", 12345)).toBe(true);
    expect(existsSync(acquired.lockFilePath)).toBe(false);
    expect(releaseRunnerLock(acquired.lockFilePath, "run-1", 12345)).toBe(false);
  });

  it("refuses acquisition when an active pid holds the lock", () => {
    const stateDir = makeStateDir();
    acquireRunnerLock({
      stateDir,
      runId: "run-alive",
      pid: 4242,
      hostname: "host-a"
    });

    expect(() =>
      acquireRunnerLock({
        stateDir,
        runId: "run-second",
        pid: 5555,
        hostname: "host-a",
        isPidAlive: () => true
      })
    ).toThrow(LockHeldError);
  });

  it("takes over stale lock when holding pid is dead", () => {
    const stateDir = makeStateDir();
    const first = acquireRunnerLock({
      stateDir,
      runId: "run-dead",
      pid: 999_999,
      hostname: "host-a"
    });

    const taken = acquireRunnerLock({
      stateDir,
      runId: "run-new",
      pid: 5555,
      hostname: "host-a",
      isPidAlive: () => false
    });

    expect(taken.lockFilePath).toBe(first.lockFilePath);
    expect(taken.staleTakenOver?.runId).toBe("run-dead");
    expect(taken.staleTakenOver?.pid).toBe(999_999);
    expect(taken.record.runId).toBe("run-new");
  });

  it("recovers cleanly if lock file was truncated/corrupted by a sudden crash", () => {
    const stateDir = makeStateDir();
    writeFileSync(join(stateDir, "runner.lock.json"), "{broken json", "utf8");
    const recovered = acquireRunnerLock({ stateDir, runId: "run-x", pid: 100 });
    expect(recovered.record.runId).toBe("run-x");
    expect(recovered.staleTakenOver).toBeUndefined();

    writeFileSync(join(stateDir, "runner.lock.json"), "42", "utf8");
    expect(acquireRunnerLock({ stateDir, runId: "run-y", pid: 100 }).record.runId).toBe("run-y");

    writeFileSync(join(stateDir, "runner.lock.json"), JSON.stringify({ pid: "bad" }), "utf8");
    expect(acquireRunnerLock({ stateDir, runId: "run-z", pid: 100 }).record.runId).toBe("run-z");
  });

  it("defaultIsPidAlive detects current live process and non-positive pids", () => {
    expect(defaultIsPidAlive(process.pid)).toBe(true);
    expect(defaultIsPidAlive(0)).toBe(false);
    expect(defaultIsPidAlive(-1)).toBe(false);
  });
});

