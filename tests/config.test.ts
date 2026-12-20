import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CREW_OWN_REPO,
  ConfigValidationError,
  loadConfig,
  validateLiveConfig
} from "../src/config.js";

describe("loadConfig", () => {
  it("loads default values resolved against cwd", () => {
    const cwd = resolve("/tmp/night-crew-demo");
    const cfg = loadConfig({}, cwd);

    expect(cfg).toEqual({
      stateDir: resolve(cwd, ".crew-state"),
      runsDir: resolve(cwd, "runs"),
      workspacesDir: resolve(cwd, ".workspaces"),
      targetRepo: "owner/repo",
      targetBaseBranch: "main",
      targetRepoDir: cwd,
      sonarOrg: "mohitjeswani01",
      sonarTargetProjectKey: "mohitjeswani01_night-shift-crew",
      maxJobsPerRun: 5,
      maxFilesPerFix: 2,
      maxDiffLines: 120,
      jobTimeoutMin: 10,
      cooldownSec: 15,
      runDurationHours: 6,
      idlePollSec: 600,
      heartbeatIntervalSec: 300,
      maxOpenNightshiftPrs: 10,
      maxConsecutiveFailures: 4,
      maxTirionCallsPerRun: 25,
      minFreeDiskMb: 500,
      tirionCommand: "tirion",
      tirionProvider: "github-copilot",
      tirionModel: "gpt-4o-mini",
      dryRun: false
    });
  });

  it("parses valid custom environment overrides", () => {
    const cwd = resolve("/tmp/night-crew-demo");
    const cfg = loadConfig(
      {
        NIGHT_CREW_STATE_DIR: "custom-state",
        NIGHT_CREW_RUNS_DIR: "custom-runs",
        NIGHT_CREW_WORKSPACES_DIR: "custom-ws",
        TARGET_REPO: "acme/service",
        TARGET_BASE_BRANCH: "develop",
        TARGET_REPO_DIR: "target-checkout",
        TARGET_TEST_COMMAND: "npm test",
        SONAR_ORG: "acme",
        SONAR_TARGET_PROJECT_KEY: "acme_service",
        SONAR_TOKEN: "sqp_placeholder",
        GITHUB_TOKEN: "ghp_placeholder",
        MAX_JOBS_PER_RUN: "12",
        MAX_FILES_PER_FIX: "3",
        MAX_DIFF_LINES: "200",
        JOB_TIMEOUT_MIN: "15",
        COOLDOWN_SEC: "0",
        RUN_DURATION_HOURS: "4.5",
        DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123/abc",
        TIRION_COMMAND: "/usr/local/bin/tirion",
        TIRION_PROVIDER: "anthropic",
        TIRION_MODEL: "claude-haiku-4.5",
        NIGHT_CREW_DRY_RUN: "1"
      },
      cwd
    );

    expect(cfg).toEqual({
      stateDir: resolve(cwd, "custom-state"),
      runsDir: resolve(cwd, "custom-runs"),
      workspacesDir: resolve(cwd, "custom-ws"),
      targetRepo: "acme/service",
      targetBaseBranch: "develop",
      targetRepoDir: resolve(cwd, "target-checkout"),
      targetTestCommand: "npm test",
      sonarOrg: "acme",
      sonarTargetProjectKey: "acme_service",
      sonarToken: "sqp_placeholder",
      githubToken: "ghp_placeholder",
      maxJobsPerRun: 12,
      maxFilesPerFix: 3,
      maxDiffLines: 200,
      jobTimeoutMin: 15,
      cooldownSec: 0,
      runDurationHours: 4.5,
      idlePollSec: 600,
      heartbeatIntervalSec: 300,
      maxOpenNightshiftPrs: 10,
      maxConsecutiveFailures: 4,
      maxTirionCallsPerRun: 25,
      minFreeDiskMb: 500,
      discordWebhookUrl: "https://discord.com/api/webhooks/123/abc",
      tirionCommand: "/usr/local/bin/tirion",
      tirionProvider: "anthropic",
      tirionModel: "claude-haiku-4.5",
      dryRun: true
    });

    expect(() => {
      validateLiveConfig(cfg);
    }).not.toThrow();

    expect(loadConfig({ NIGHT_CREW_DRY_RUN: "false" }, cwd).dryRun).toBe(false);
    expect(loadConfig({ NIGHT_CREW_DRY_RUN: "0" }, cwd).dryRun).toBe(false);
    expect(loadConfig({ NIGHT_CREW_DRY_RUN: "TRUE" }, cwd).dryRun).toBe(true);
  });

  it("rejects blank strings and invalid repo or webhook URLs", () => {
    expect(() =>
      loadConfig({ SONAR_TARGET_PROJECT_KEY: "   " }, "/tmp/demo")
    ).toThrow(ConfigValidationError);
    expect(() =>
      loadConfig({ TARGET_REPO: "invalid-slug" }, "/tmp/demo")
    ).toThrow(ConfigValidationError);
    expect(() =>
      loadConfig({ DISCORD_WEBHOOK_URL: "not-a-url" }, "/tmp/demo")
    ).toThrow(ConfigValidationError);
    expect(() =>
      loadConfig(
        { DISCORD_WEBHOOK_URL: "http://insecure.example/hook" },
        "/tmp/demo"
      )
    ).toThrow(ConfigValidationError);
  });

  it("rejects invalid numeric and boolean bounds", () => {
    for (const bad of ["0", "-3", "1.5", "abc", ""]) {
      expect(() =>
        loadConfig({ MAX_JOBS_PER_RUN: bad }, "/tmp/demo")
      ).toThrow(ConfigValidationError);
    }
    expect(() =>
      loadConfig({ COOLDOWN_SEC: "-1" }, "/tmp/demo")
    ).toThrow(ConfigValidationError);
    expect(() =>
      loadConfig({ RUN_DURATION_HOURS: "0" }, "/tmp/demo")
    ).toThrow(ConfigValidationError);
    expect(() =>
      loadConfig({ NIGHT_CREW_DRY_RUN: "yes" }, "/tmp/demo")
    ).toThrow(ConfigValidationError);
  });

  it("validates required live fields in validateLiveConfig", () => {
    const base = loadConfig({}, "/tmp/demo");
    expect(() => {
      validateLiveConfig(base);
    }).toThrow("TARGET_REPO");

    const withRepo = loadConfig({ TARGET_REPO: "acme/app" }, "/tmp/demo");
    expect(() => {
      validateLiveConfig(withRepo);
    }).toThrow("SONAR_TOKEN");

    const withSonar = loadConfig(
      { TARGET_REPO: "acme/app", SONAR_TOKEN: "tok" },
      "/tmp/demo"
    );
    expect(() => {
      validateLiveConfig(withSonar);
    }).toThrow("GITHUB_TOKEN");

    const selfTarget = loadConfig(
      {
        TARGET_REPO: CREW_OWN_REPO,
        SONAR_TOKEN: "tok",
        GITHUB_TOKEN: "gh"
      },
      "/tmp/demo"
    );
    expect(() => {
      validateLiveConfig(selfTarget);
    }).toThrow("must not equal this crew's own repository");
  });
});
