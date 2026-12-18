import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigValidationError, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("loads default values resolved against cwd", () => {
    const cwd = resolve("/tmp/night-crew-demo");
    const cfg = loadConfig({}, cwd);

    expect(cfg).toEqual({
      stateDir: resolve(cwd, ".crew-state"),
      runsDir: resolve(cwd, "runs"),
      maxJobsPerNight: 5,
      sonarProjectKey: "mohitjeswani01_night-shift-crew",
      sonarOrganization: "mohitjeswani01",
      repoWorktree: cwd,
      dryRun: false
    });
  });

  it("parses valid custom environment overrides", () => {
    const cwd = resolve("/tmp/night-crew-demo");
    const cfg = loadConfig(
      {
        NIGHT_CREW_STATE_DIR: "custom-state",
        NIGHT_CREW_RUNS_DIR: "custom-runs",
        NIGHT_CREW_MAX_JOBS: "12",
        SONAR_PROJECT_KEY: "org_repo",
        SONAR_ORGANIZATION: "org",
        NIGHT_CREW_WORKTREE: "worktree",
        NIGHT_CREW_DRY_RUN: "1"
      },
      cwd
    );

    expect(cfg).toEqual({
      stateDir: resolve(cwd, "custom-state"),
      runsDir: resolve(cwd, "custom-runs"),
      maxJobsPerNight: 12,
      sonarProjectKey: "org_repo",
      sonarOrganization: "org",
      repoWorktree: resolve(cwd, "worktree"),
      dryRun: true
    });

    expect(loadConfig({ NIGHT_CREW_DRY_RUN: "false" }, cwd).dryRun).toBe(false);
    expect(loadConfig({ NIGHT_CREW_DRY_RUN: "0" }, cwd).dryRun).toBe(false);
    expect(loadConfig({ NIGHT_CREW_DRY_RUN: "TRUE" }, cwd).dryRun).toBe(true);
  });

  it("rejects blank strings", () => {
    expect(() =>
      loadConfig({ SONAR_PROJECT_KEY: "   " }, "/tmp/demo")
    ).toThrow(ConfigValidationError);
  });

  it("rejects non-positive or non-integer NIGHT_CREW_MAX_JOBS", () => {
    for (const bad of ["0", "-3", "1.5", "abc", ""]) {
      expect(() =>
        loadConfig({ NIGHT_CREW_MAX_JOBS: bad }, "/tmp/demo")
      ).toThrow(ConfigValidationError);
    }
  });

  it("rejects invalid NIGHT_CREW_DRY_RUN values", () => {
    expect(() =>
      loadConfig({ NIGHT_CREW_DRY_RUN: "yes" }, "/tmp/demo")
    ).toThrow(ConfigValidationError);
  });
});

