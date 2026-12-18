import { resolve } from "node:path";
import type { CrewConfig } from "./types.js";

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

function readNonBlank(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: string
): string {
  const raw = env[key];
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ConfigValidationError(`${key} must not be blank`);
  }
  return trimmed;
}

function readPositiveInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number
): number {
  const raw = env[key];
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ConfigValidationError(`${key} must be a positive integer`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ConfigValidationError(`${key} must be a positive integer`);
  }
  return parsed;
}

function readBoolean(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: boolean
): boolean {
  const raw = env[key];
  if (raw === undefined) {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  throw new ConfigValidationError(
    `${key} must be "true", "false", "1", or "0"`
  );
}

/**
 * Load and validate non-secret runtime configuration from environment variables.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): CrewConfig {
  const stateDir = resolve(
    cwd,
    readNonBlank(env, "NIGHT_CREW_STATE_DIR", ".crew-state")
  );
  const runsDir = resolve(cwd, readNonBlank(env, "NIGHT_CREW_RUNS_DIR", "runs"));
  const repoWorktree = resolve(
    cwd,
    readNonBlank(env, "NIGHT_CREW_WORKTREE", cwd)
  );
  const maxJobsPerNight = readPositiveInt(env, "NIGHT_CREW_MAX_JOBS", 5);
  const sonarProjectKey = readNonBlank(
    env,
    "SONAR_PROJECT_KEY",
    "mohitjeswani01_night-shift-crew"
  );
  const sonarOrganization = readNonBlank(
    env,
    "SONAR_ORGANIZATION",
    "mohitjeswani01"
  );
  const dryRun = readBoolean(env, "NIGHT_CREW_DRY_RUN", false);

  return {
    stateDir,
    runsDir,
    maxJobsPerNight,
    sonarProjectKey,
    sonarOrganization,
    repoWorktree,
    dryRun
  };
}

