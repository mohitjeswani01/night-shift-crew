import { existsSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CommandSubagentRunner,
  LocalSandbox,
  createShellSubagentProfile
} from "@future-agi/omega-core";
import { CREW_OWN_REPO, loadConfig, validateLiveConfig } from "./config.js";
import { execCommand, type CommandRunner } from "./exec.js";
import { buildTirionSafeEnv } from "./fixer.js";
import { fetchJsonWithRetry, HttpApiError, type HttpFetch } from "./http.js";
import type { CrewConfig } from "./types.js";

const GITHUB_API_BASE = "https://api.github.com";
const SONAR_API_BASE = "https://sonarcloud.io";

const OMEGA_CREDENTIAL_ENV_KEYS = [
  "OMEGA_MODEL_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY"
] as const;

export interface PreflightCheckResult {
  readonly name: string;
  readonly status: "PASS" | "FAIL";
  readonly detail: string;
  readonly fixHint?: string;
}

export interface PreflightReport {
  readonly passed: boolean;
  readonly checks: readonly PreflightCheckResult[];
}

export interface PreflightOptions {
  readonly config?: CrewConfig;
  readonly crewRepoDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly githubBaseUrl?: string;
  readonly sonarBaseUrl?: string;
  readonly fetchFn?: HttpFetch;
  readonly runCommand?: CommandRunner;
  readonly subagentRunner?: CommandSubagentRunner;
  readonly tirionBaseArgs?: readonly string[];
  readonly statfs?: (path: string) => { bavail: number; bsize: number };
}

interface GitHubRepoResponse {
  readonly full_name?: string;
  readonly permissions?: {
    readonly pull?: boolean;
    readonly push?: boolean;
  };
}

/**
 * Parse a GitHub `owner/repo` slug from HTTPS or SSH git remote URLs.
 */
export function parseGitHubRepoSlug(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, "");
  const httpOrSshUrl = /^(?:https?|ssh):\/\/(?:[^@]+@)?[^/]+\/([^/]+\/[^/]+)$/i.exec(trimmed);
  if (httpOrSshUrl?.[1]) {
    return httpOrSshUrl[1];
  }
  const scpMatch = /^[^@]+@[^:]+:([^/]+\/[^/]+)$/.exec(trimmed);
  if (scpMatch?.[1]) {
    return scpMatch[1];
  }
  return undefined;
}

function pass(name: string, detail: string): PreflightCheckResult {
  return { name, status: "PASS", detail };
}

function fail(
  name: string,
  detail: string,
  fixHint: string
): PreflightCheckResult {
  return { name, status: "FAIL", detail, fixHint };
}

async function detectCrewRepoSlug(
  crewRepoDir: string,
  runCommand: CommandRunner
): Promise<string> {
  const remote = await runCommand(
    "git",
    ["-C", crewRepoDir, "remote", "get-url", "origin"],
    { timeoutMs: 5_000 }
  ).catch(() => undefined);
  if (remote?.exitCode === 0) {
    const slug = parseGitHubRepoSlug(remote.stdout);
    if (slug) {
      return slug;
    }
  }
  return CREW_OWN_REPO;
}

async function checkConfig(
  config: CrewConfig,
  crewRepoDir: string,
  runCommand: CommandRunner
): Promise<PreflightCheckResult> {
  try {
    const crewSlug = await detectCrewRepoSlug(crewRepoDir, runCommand);
    validateLiveConfig(config, crewSlug);
    return pass("config", `TARGET_REPO=${config.targetRepo} validated`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return fail(
      "config",
      msg,
      "Set TARGET_REPO (not night-shift-crew), SONAR_TOKEN, and GITHUB_TOKEN in .env"
    );
  }
}

async function checkGitAvailable(
  runCommand: CommandRunner
): Promise<PreflightCheckResult> {
  try {
    const res = await runCommand("git", ["--version"], { timeoutMs: 5_000 });
    if (res.exitCode === 0) {
      return pass("git", res.stdout.trim() || "git available");
    }
    return fail("git", `git exited ${String(res.exitCode)}`, "Install git");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return fail("git", msg, "Install git and ensure it is on PATH");
  }
}

async function checkTargetRepoDir(
  config: CrewConfig,
  runCommand: CommandRunner
): Promise<PreflightCheckResult> {
  if (!existsSync(config.targetRepoDir)) {
    return fail(
      "target_repo_dir",
      `Directory does not exist: ${config.targetRepoDir}`,
      "Clone TARGET_REPO locally and set TARGET_REPO_DIR"
    );
  }

  const origin = await runCommand(
    "git",
    ["-C", config.targetRepoDir, "remote", "get-url", "origin"],
    { timeoutMs: 5_000 }
  );
  if (origin.exitCode !== 0) {
    return fail(
      "target_repo_dir",
      "TARGET_REPO_DIR is not a git repository with an origin remote",
      "Clone TARGET_REPO into TARGET_REPO_DIR"
    );
  }

  const originSlug = parseGitHubRepoSlug(origin.stdout);
  if (
    !originSlug ||
    originSlug.toLowerCase() !== config.targetRepo.toLowerCase()
  ) {
    return fail(
      "target_repo_dir",
      `Origin "${originSlug ?? origin.stdout.trim()}" does not match TARGET_REPO "${config.targetRepo}"`,
      "Point TARGET_REPO_DIR to a clean clone of TARGET_REPO"
    );
  }

  const status = await runCommand(
    "git",
    ["-C", config.targetRepoDir, "status", "--porcelain"],
    { timeoutMs: 5_000 }
  );
  if (status.exitCode !== 0 || status.stdout.trim().length > 0) {
    return fail(
      "target_repo_dir",
      "TARGET_REPO_DIR has uncommitted changes",
      "Commit, stash, or reset changes in TARGET_REPO_DIR so the clone is clean"
    );
  }

  const baseCheck = await runCommand(
    "git",
    [
      "-C",
      config.targetRepoDir,
      "rev-parse",
      "--verify",
      config.targetBaseBranch
    ],
    { timeoutMs: 5_000 }
  );
  if (baseCheck.exitCode !== 0) {
    return fail(
      "target_repo_dir",
      `Base branch "${config.targetBaseBranch}" not found in TARGET_REPO_DIR`,
      `Fetch or checkout TARGET_BASE_BRANCH=${config.targetBaseBranch}`
    );
  }

  return pass(
    "target_repo_dir",
    `Clean clone matching ${originSlug} on ${config.targetBaseBranch}`
  );
}

async function checkSonarQube(
  config: CrewConfig,
  sonarBase: string,
  fetchFn: HttpFetch
): Promise<PreflightCheckResult> {
  if (!config.sonarToken) {
    return fail(
      "sonarqube",
      "SONAR_TOKEN is missing",
      "Set SONAR_TOKEN in .env"
    );
  }
  const url = `${sonarBase}/api/components/show?${new URLSearchParams({
    component: config.sonarTargetProjectKey
  }).toString()}`;
  try {
    await fetchJsonWithRetry<unknown>(
      url,
      {
        headers: {
          Authorization: `Bearer ${config.sonarToken}`,
          Accept: "application/json"
        }
      },
      { fetchFn, maxRetries: 1, baseDelayMs: 10 }
    );
    return pass("sonarqube", `Project ${config.sonarTargetProjectKey} reachable`);
  } catch (error) {
    if (error instanceof HttpApiError) {
      const hint =
        error.status === 404
          ? `Check SONAR_TARGET_PROJECT_KEY (${config.sonarTargetProjectKey})`
          : "Verify SONAR_TOKEN permissions and network access";
      return fail("sonarqube", `SonarQube API returned ${String(error.status)}`, hint);
    }
    const msg = error instanceof Error ? error.message : String(error);
    return fail("sonarqube", msg, "Verify SonarQube Cloud connectivity");
  }
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Ensure the `night-shift` label exists on the target GitHub repository,
 * creating it via the API if missing.
 */
export async function ensureNightShiftLabel(options: {
  readonly targetRepo: string;
  readonly githubToken: string;
  readonly githubBaseUrl?: string;
  readonly fetchFn?: HttpFetch;
}): Promise<PreflightCheckResult> {
  const githubBase = trimTrailingSlashes(
    options.githubBaseUrl ?? GITHUB_API_BASE
  );
  const fetchFn = options.fetchFn ?? fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.githubToken}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "night-shift-crew"
  };

  try {
    await fetchJsonWithRetry<unknown>(
      `${githubBase}/repos/${options.targetRepo}/labels/night-shift`,
      { headers },
      { fetchFn, maxRetries: 0 }
    );
    return pass("github_label", 'Label "night-shift" exists on target repo');
  } catch (error) {
    if (!(error instanceof HttpApiError) || error.status !== 404) {
      const msg = error instanceof Error ? error.message : String(error);
      return fail(
        "github_label",
        `Failed checking "night-shift" label: ${msg}`,
        "Verify GITHUB_TOKEN repo/issues permissions"
      );
    }
  }

  try {
    await fetchJsonWithRetry<unknown>(
      `${githubBase}/repos/${options.targetRepo}/labels`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "night-shift",
          color: "5319e7",
          description: "Automated Tech Debt Night Crew fix"
        })
      },
      { fetchFn, maxRetries: 0 }
    );
    return pass("github_label", 'Created missing "night-shift" label on target repo');
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return fail(
      "github_label",
      `Could not create "night-shift" label: ${msg}`,
      'Grant GITHUB_TOKEN issues:write (or repo) scope, or create label "night-shift" manually'
    );
  }
}

async function checkGitHub(
  config: CrewConfig,
  githubBase: string,
  fetchFn: HttpFetch
): Promise<PreflightCheckResult> {
  if (!config.githubToken) {
    return fail("github", "GITHUB_TOKEN is missing", "Set GITHUB_TOKEN in .env");
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.githubToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "night-shift-crew"
  };

  try {
    const repo = await fetchJsonWithRetry<GitHubRepoResponse>(
      `${githubBase}/repos/${config.targetRepo}`,
      { headers },
      { fetchFn, maxRetries: 0 }
    );
    if (repo.permissions?.push !== true) {
      return fail(
        "github",
        `GITHUB_TOKEN lacks push permission on ${config.targetRepo}`,
        "Grant Contents:read+write and Pull Requests:read+write on TARGET_REPO"
      );
    }
    await fetchJsonWithRetry<unknown>(
      `${githubBase}/repos/${config.targetRepo}/pulls?state=open&per_page=1`,
      { headers },
      { fetchFn, maxRetries: 0 }
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return fail(
      "github",
      `GitHub check failed: ${msg}`,
      "Verify GITHUB_TOKEN and TARGET_REPO"
    );
  }

  return ensureNightShiftLabel({
    targetRepo: config.targetRepo,
    githubToken: config.githubToken,
    githubBaseUrl: githubBase,
    fetchFn
  });
}

async function checkTirionSmoke(
  config: CrewConfig,
  env: NodeJS.ProcessEnv,
  tirionBaseArgs: readonly string[] | undefined,
  subagentRunner: CommandSubagentRunner | undefined
): Promise<PreflightCheckResult> {
  const scratchDir = mkdtempSync(join(tmpdir(), "tirion-preflight-"));
  try {
    writeFileSync(
      join(scratchDir, "sample.ts"),
      "export function answer(): number {\n  const unused = 1;\n  return 2;\n}\n",
      "utf8"
    );
    const args = [
      ...(tirionBaseArgs ?? []),
      "-C",
      scratchDir,
      "--mode",
      "build",
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "fail-on-ask",
      "--in-process",
      "--ephemeral",
      "--format",
      "result-json",
      "--timeout",
      "30",
      "--build-provider-profile",
      config.tirionProvider,
      "--build-base-model",
      config.tirionModel,
      "--prompt",
      "-"
    ];
    const runner = subagentRunner ?? new CommandSubagentRunner();
    const res = await runner.run({
      task: "Make a minimal valid edit in sample.ts if needed; do not run git.",
      profile: createShellSubagentProfile({
        id: "tirion-preflight",
        name: "Tirion Preflight Smoke",
        runtime: "code-agent",
        command: config.tirionCommand,
        args,
        env: buildTirionSafeEnv(env),
        timeoutMs: 35_000
      }),
      sandbox: new LocalSandbox({
        mode: "local",
        root: scratchDir,
        inheritEnv: false,
        tempDirectory: "shared"
      })
    });
    if (res.status === "succeeded") {
      return pass("tirion_smoke", "Headless Tirion smoke check succeeded");
    }
    return fail(
      "tirion_smoke",
      `Tirion exited with status ${res.status} (${res.stderr.trim() || res.stdout.trim()})`,
      `Run "${config.tirionCommand} doctor" and verify provider login`
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return fail(
      "tirion_smoke",
      msg,
      `Ensure TIRION_COMMAND="${config.tirionCommand}" is installed and authenticated`
    );
  } finally {
    rmSync(scratchDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function checkOmegaCredentials(env: NodeJS.ProcessEnv): PreflightCheckResult {
  const presentKey = OMEGA_CREDENTIAL_ENV_KEYS.find((key) => {
    const val = env[key];
    return typeof val === "string" && val.trim().length > 0;
  });
  if (presentKey) {
    return pass("omega_credentials", `Credential env ${presentKey} present`);
  }
  return fail(
    "omega_credentials",
    "No Omega LLM provider credential found in environment",
    `Set one of: ${OMEGA_CREDENTIAL_ENV_KEYS.join(", ")}`
  );
}

function checkDiskSpace(
  config: CrewConfig,
  statfs: (path: string) => { bavail: number; bsize: number }
): PreflightCheckResult {
  let probePath = config.workspacesDir;
  while (!existsSync(probePath)) {
    const parent = dirname(probePath);
    if (parent === probePath) {
      break;
    }
    probePath = parent;
  }
  try {
    const stats = statfs(probePath);
    const freeMb = Math.floor((stats.bavail * stats.bsize) / (1024 * 1024));
    if (freeMb < config.minFreeDiskMb) {
      return fail(
        "disk_space",
        `Only ${String(freeMb)} MB free (minimum ${String(config.minFreeDiskMb)} MB)`,
        "Free disk space or prune stale .workspaces directories"
      );
    }
    return pass("disk_space", `${String(freeMb)} MB free`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return fail(
      "disk_space",
      `Failed checking disk space: ${msg}`,
      "Verify filesystem permissions on workspaces directory"
    );
  }
}

/**
 * Run all preflight checks before starting overnight remediation.
 */
export async function runPreflight(
  options: PreflightOptions = {}
): Promise<PreflightReport> {
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfig(env);
  const runCommand = options.runCommand ?? execCommand;
  const fetchFn = options.fetchFn ?? fetch;
  const githubBase = trimTrailingSlashes(
    options.githubBaseUrl ?? GITHUB_API_BASE
  );
  const sonarBase = trimTrailingSlashes(
    options.sonarBaseUrl ?? SONAR_API_BASE
  );
  const crewRepoDir = options.crewRepoDir ?? process.cwd();
  const statfs = options.statfs ?? ((p: string) => statfsSync(p));

  const checks: PreflightCheckResult[] = [
    await checkConfig(config, crewRepoDir, runCommand),
    await checkGitAvailable(runCommand),
    await checkTargetRepoDir(config, runCommand),
    await checkSonarQube(config, sonarBase, fetchFn),
    await checkGitHub(config, githubBase, fetchFn),
    await checkTirionSmoke(
      config,
      env,
      options.tirionBaseArgs,
      options.subagentRunner
    ),
    checkOmegaCredentials(env),
    checkDiskSpace(config, statfs)
  ];

  return {
    passed: checks.every((c) => c.status === "PASS"),
    checks
  };
}

export function formatPreflightReport(report: PreflightReport): string {
  return report.checks
    .map((check) => {
      const base = `[${check.status}] ${check.name}: ${check.detail}`;
      return check.fixHint ? `${base}\n  fix: ${check.fixHint}` : base;
    })
    .join("\n");
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const report = await runPreflight();
  process.stdout.write(`${formatPreflightReport(report)}\n`);
  if (!report.passed) {
    process.exitCode = 1;
  }
}

