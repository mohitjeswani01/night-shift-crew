import { existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { writeFileAtomic } from "./job-store.js";

export function stopFilePath(stateDir: string): string {
  return join(stateDir, "STOP");
}

export function hasStopFile(stateDir: string): boolean {
  return existsSync(stopFilePath(stateDir));
}

/**
 * Create `<stateDir>/STOP` atomically so the running crew stops gracefully after its in-flight job.
 */
export function writeStopFile(
  stateDir: string,
  reason = "requested via npm run stop",
  clock: () => Date = () => new Date()
): string {
  const path = stopFilePath(stateDir);
  const payload = JSON.stringify(
    { requestedAt: clock().toISOString(), reason },
    null,
    2
  );
  writeFileAtomic(path, `${payload}\n`);
  return path;
}

/**
 * Remove a stale `<stateDir>/STOP` file if present. Returns true if removed.
 */
export function clearStopFile(stateDir: string): boolean {
  const path = stopFilePath(stateDir);
  if (!existsSync(path)) {
    return false;
  }
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export function runStopCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): string {
  const config = loadConfig(env);
  const reason = argv.filter((arg) => arg !== "--").join(" ").trim();
  const path = writeStopFile(
    config.stateDir,
    reason.length > 0 ? reason : "requested via npm run stop"
  );
  return path;
}

const currentFile = fileURLToPath(import.meta.url);
if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === currentFile
) {
  try {
    const path = runStopCli();
    process.stdout.write(`STOP file created: ${path}\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  }
}

