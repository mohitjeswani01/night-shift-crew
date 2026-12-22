import { resolve } from "node:path";
import type { CrewConfig } from "./types.js";

export const CREW_OWN_REPO = "mohitjeswani01/night-shift-crew";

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

function readOptionalNonBlank(
  env: NodeJS.ProcessEnv,
  key: string
): string | undefined {
  const raw = env[key];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length === 0 ? undefined : trimmed;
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

function readNonNegativeInt(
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
    throw new ConfigValidationError(`${key} must be a non-negative integer`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ConfigValidationError(`${key} must be a non-negative integer`);
  }
  return parsed;
}

function readPositiveNumber(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number
): number {
  const raw = env[key];
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ConfigValidationError(`${key} must be a positive number`);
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

function readRepoSlug(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: string
): string {
  const value = readNonBlank(env, key, fallback);
  if (!/^[^/\s]+\/[^/\s]+$/.test(value)) {
    throw new ConfigValidationError(`${key} must be formatted as owner/name`);
  }
  return value;
}

function readOptionalHttpsUrl(
  env: NodeJS.ProcessEnv,
  key: string
): string | undefined {
  const value = readOptionalNonBlank(env, key);
  if (value === undefined) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigValidationError(`${key} must be a valid URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new ConfigValidationError(`${key} must use https://`);
  }
  return parsed.toString();
}

/**
 * Load and validate runtime configuration from environment variables.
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
  const workspacesDir = resolve(
    cwd,
    readNonBlank(env, "NIGHT_CREW_WORKSPACES_DIR", ".workspaces")
  );
  const targetRepo = readRepoSlug(env, "TARGET_REPO", "owner/repo");
  const targetBaseBranch = readNonBlank(env, "TARGET_BASE_BRANCH", "main");
  const targetRepoDir = resolve(
    cwd,
    readNonBlank(env, "TARGET_REPO_DIR", cwd)
  );
  const targetTestCommand = readOptionalNonBlank(env, "TARGET_TEST_COMMAND");

  const sonarOrg = readNonBlank(env, "SONAR_ORG", "mohitjeswani01");
  const sonarTargetProjectKey = readNonBlank(
    env,
    "SONAR_TARGET_PROJECT_KEY",
    "mohitjeswani01_night-shift-crew"
  );
  const sonarToken = readOptionalNonBlank(env, "SONAR_TOKEN");
  const githubToken = readOptionalNonBlank(env, "GITHUB_TOKEN");

  const maxJobsPerRun = readPositiveInt(env, "MAX_JOBS_PER_RUN", 5);
  const maxFilesPerFix = readPositiveInt(env, "MAX_FILES_PER_FIX", 2);
  const maxDiffLines = readPositiveInt(env, "MAX_DIFF_LINES", 120);
  const jobTimeoutMin = readPositiveInt(env, "JOB_TIMEOUT_MIN", 10);
  const cooldownSec = readNonNegativeInt(env, "COOLDOWN_SEC", 15);
  const runDurationHours = readPositiveNumber(env, "RUN_DURATION_HOURS", 6);
  const idlePollSec = readPositiveInt(env, "IDLE_POLL_SEC", 600);
  const heartbeatIntervalSec = readPositiveInt(
    env,
    "HEARTBEAT_INTERVAL_SEC",
    300
  );
  const maxOpenNightshiftPrs = readPositiveInt(
    env,
    "MAX_OPEN_NIGHTSHIFT_PRS",
    10
  );
  const maxConsecutiveFailures = readPositiveInt(
    env,
    "MAX_CONSECUTIVE_FAILURES",
    4
  );
  const maxTirionCallsPerRun = readPositiveInt(
    env,
    "MAX_TIRION_CALLS_PER_RUN",
    25
  );
  const minFreeDiskMb = readPositiveInt(env, "MIN_FREE_DISK_MB", 500);
  const discordWebhookUrl = readOptionalHttpsUrl(env, "DISCORD_WEBHOOK_URL");

  const tirionCommand = readNonBlank(env, "TIRION_COMMAND", "tirion");
  const tirionProvider = readNonBlank(
    env,
    "TIRION_PROVIDER",
    "github-copilot"
  );
  const tirionModel = readNonBlank(env, "TIRION_MODEL", "gpt-4o-mini");
  const dryRun = readBoolean(env, "NIGHT_CREW_DRY_RUN", false);

  return {
    stateDir,
    runsDir,
    workspacesDir,
    targetRepo,
    targetBaseBranch,
    targetRepoDir,
    ...(targetTestCommand !== undefined ? { targetTestCommand } : {}),
    sonarOrg,
    sonarTargetProjectKey,
    ...(sonarToken !== undefined ? { sonarToken } : {}),
    ...(githubToken !== undefined ? { githubToken } : {}),
    maxJobsPerRun,
    maxFilesPerFix,
    maxDiffLines,
    jobTimeoutMin,
    cooldownSec,
    runDurationHours,
    idlePollSec,
    heartbeatIntervalSec,
    maxOpenNightshiftPrs,
    maxConsecutiveFailures,
    maxTirionCallsPerRun,
    minFreeDiskMb,
    ...(discordWebhookUrl !== undefined ? { discordWebhookUrl } : {}),
    tirionCommand,
    tirionProvider,
    tirionModel,
    dryRun
  };
}

/**
 * Verify that live external API credentials and target repository settings are populated
 * and that TARGET_REPO does not point at this crew's own repository.
 */
export function validateLiveConfig(
  config: CrewConfig,
  crewRepoSlug: string = CREW_OWN_REPO
): void {
  if (config.targetRepo === "owner/repo") {
    throw new ConfigValidationError(
      "TARGET_REPO must be set to a real owner/name repository"
    );
  }
  const normalizedTarget = config.targetRepo.trim().toLowerCase();
  if (
    normalizedTarget === CREW_OWN_REPO.toLowerCase() ||
    normalizedTarget === crewRepoSlug.trim().toLowerCase()
  ) {
    throw new ConfigValidationError(
      `TARGET_REPO (${config.targetRepo}) must not equal this crew's own repository (${crewRepoSlug})`
    );
  }
  if (!config.sonarToken) {
    throw new ConfigValidationError("SONAR_TOKEN is required for live runs");
  }
  if (!config.githubToken) {
    throw new ConfigValidationError("GITHUB_TOKEN is required for live runs");
  }
}
