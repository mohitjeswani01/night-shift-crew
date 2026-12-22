import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CREW_OWN_REPO, loadConfig } from "../src/config.js";
import { execCommand, runGit } from "../src/exec.js";
import type { HttpFetch } from "../src/http.js";
import {
  ensureNightShiftLabel,
  formatPreflightReport,
  parseGitHubRepoSlug,
  runPreflight
} from "../src/preflight.js";
import type { CrewConfig } from "../src/types.js";

const STUB_CLI = resolve("tests/fixtures/tirion-stub.mjs");

async function initCleanTargetClone(root: string): Promise<string> {
  const bareDir = join(root, "remote.git");
  const cloneDir = join(root, "target-clone");
  mkdirSync(bareDir, { recursive: true });
  await runGit(execCommand, bareDir, ["init", "--bare", "-b", "main"]);
  await execCommand("git", ["clone", bareDir, cloneDir], { timeoutMs: 15_000 });
  await runGit(execCommand, cloneDir, ["config", "user.email", "t@example.com"]);
  await runGit(execCommand, cloneDir, ["config", "user.name", "Test"]);
  writeFileSync(join(cloneDir, "README.md"), "target repo\n", "utf8");
  await runGit(execCommand, cloneDir, ["add", "."]);
  await runGit(execCommand, cloneDir, ["commit", "-m", "init"]);
  await runGit(execCommand, cloneDir, ["push", "-u", "origin", "main"]);
  await runGit(execCommand, cloneDir, [
    "remote",
    "set-url",
    "origin",
    "https://github.com/acme/widget.git"
  ]);
  return cloneDir;
}

function makeConfig(root: string, targetRepoDir: string, overrides: Partial<CrewConfig> = {}): CrewConfig {
  const base = loadConfig({
    TARGET_REPO: "acme/widget",
    TARGET_REPO_DIR: targetRepoDir,
    TARGET_BASE_BRANCH: "main",
    SONAR_ORG: "acme",
    SONAR_TARGET_PROJECT_KEY: "acme_widget",
    SONAR_TOKEN: "sonar-tok",
    GITHUB_TOKEN: "gh-tok",
    NIGHT_CREW_STATE_DIR: join(root, "state"),
    NIGHT_CREW_WORKSPACES_DIR: join(root, "workspaces"),
    NIGHT_CREW_RUNS_DIR: join(root, "runs"),
    TIRION_COMMAND: process.execPath
  });
  return { ...base, ...overrides };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("preflight checks and night-shift label guard", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-pre-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it("parses GitHub repository slugs from HTTPS and SSH URLs", () => {
    expect(parseGitHubRepoSlug("https://github.com/Acme/Widget.git")).toBe("Acme/Widget");
    expect(parseGitHubRepoSlug("git@github.com:Acme/Widget.git")).toBe("Acme/Widget");
    expect(parseGitHubRepoSlug("ssh://git@github.com/Acme/Widget")).toBe("Acme/Widget");
    expect(parseGitHubRepoSlug("not-a-repo")).toBeUndefined();
  });

  it("passes all 8 checks when environment and APIs are healthy, creating night-shift label if missing", async () => {
    const root = makeRoot();
    const targetDir = await initCleanTargetClone(root);
    const config = makeConfig(root, targetDir);
    let labelCreated = false;

    const fetchFn: HttpFetch = (url, init) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (target.includes("/api/components/show")) {
        return Promise.resolve(jsonRes({ component: { key: "acme_widget" } }));
      }
      if (target.endsWith("/repos/acme/widget")) {
        return Promise.resolve(
          jsonRes({
            full_name: "acme/widget",
            permissions: { pull: true, push: true }
          })
        );
      }
      if (target.includes("/repos/acme/widget/pulls")) {
        return Promise.resolve(jsonRes([]));
      }
      if (target.endsWith("/repos/acme/widget/labels/night-shift")) {
        return Promise.resolve(jsonRes({ message: "Not Found" }, 404));
      }
      if (target.endsWith("/repos/acme/widget/labels") && init?.method === "POST") {
        labelCreated = true;
        return Promise.resolve(jsonRes({ name: "night-shift" }, 201));
      }
      return Promise.resolve(jsonRes({}, 404));
    };

    const report = await runPreflight({
      config,
      env: { PATH: process.env.PATH ?? "", HOME: root, OMEGA_MODEL_API_KEY: "test-key" },
      fetchFn,
      tirionBaseArgs: [STUB_CLI],
      statfs: () => ({ bavail: 4096, bsize: 1024 * 1024 }),
      crewRepoDir: root
    });

    expect(labelCreated).toBe(true);
    expect(report.passed).toBe(true);
    expect(report.checks).toHaveLength(8);
    expect(formatPreflightReport(report)).toContain("[PASS] tirion_smoke");
  });

  it("refuses self-targeting crew repo and fails checks with actionable hints", async () => {
    const root = makeRoot();
    const targetDir = await initCleanTargetClone(root);
    writeFileSync(join(targetDir, "dirty.txt"), "uncommitted", "utf8");
    const config = makeConfig(root, targetDir, {
      targetRepo: CREW_OWN_REPO,
      minFreeDiskMb: 999_999
    });

    const fetchFn: HttpFetch = (url) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (target.includes("/api/components/show")) {
        return Promise.resolve(jsonRes({ errors: [{ msg: "Component not found" }] }, 404));
      }
      if (target.endsWith(`/repos/${CREW_OWN_REPO}`)) {
        return Promise.resolve(
          jsonRes({
            full_name: CREW_OWN_REPO,
            permissions: { pull: true, push: false }
          })
        );
      }
      return Promise.resolve(jsonRes({ message: "Forbidden" }, 403));
    };

    const report = await runPreflight({
      config,
      env: { PATH: process.env.PATH ?? "", HOME: root },
      fetchFn,
      tirionBaseArgs: ["nonexistent-tirion-smoke-stub.mjs"],
      statfs: () => ({ bavail: 100, bsize: 1024 * 1024 }),
      crewRepoDir: root
    });

    expect(report.passed).toBe(false);
    const byName = new Map(report.checks.map((c) => [c.name, c]));
    expect(byName.get("config")?.status).toBe("FAIL");
    expect(byName.get("config")?.detail).toContain(CREW_OWN_REPO);
    expect(byName.get("target_repo_dir")?.status).toBe("FAIL");
    expect(byName.get("sonarqube")?.status).toBe("FAIL");
    expect(byName.get("github")?.status).toBe("FAIL");
    expect(byName.get("tirion_smoke")?.status).toBe("FAIL");
    expect(byName.get("omega_credentials")?.status).toBe("FAIL");
    expect(byName.get("disk_space")?.status).toBe("FAIL");
    expect(formatPreflightReport(report)).toContain("fix:");
  });

  it("reports clear failure when GitHub token lacks permission to create night-shift label", async () => {
    const fetchFn: HttpFetch = (url, init) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (target.endsWith("/labels/night-shift")) {
        return Promise.resolve(jsonRes({ message: "Not Found" }, 404));
      }
      if (target.endsWith("/labels") && init?.method === "POST") {
        return Promise.resolve(jsonRes({ message: "Resource not accessible by token" }, 403));
      }
      return Promise.resolve(jsonRes({}, 404));
    };

    const res = await ensureNightShiftLabel({
      targetRepo: "acme/widget",
      githubToken: "gh-tok",
      fetchFn
    });
    expect(res.status).toBe("FAIL");
    expect(res.detail).toContain("403");
  });

  it("handles existing label, missing repo directory, mismatched origin, missing base branch, and API errors", async () => {
    const existingLabelRes = await ensureNightShiftLabel({
      targetRepo: "acme/widget",
      githubToken: "gh-tok",
      fetchFn: () => Promise.resolve(jsonRes({ name: "night-shift" }, 200))
    });
    expect(existingLabelRes.status).toBe("PASS");

    const serverErrRes = await ensureNightShiftLabel({
      targetRepo: "acme/widget",
      githubToken: "gh-tok",
      fetchFn: () => Promise.resolve(jsonRes({ message: "boom" }, 500))
    });
    expect(serverErrRes.status).toBe("FAIL");

    const root = makeRoot();
    const targetDir = await initCleanTargetClone(root);
    await runGit(execCommand, targetDir, [
      "remote",
      "set-url",
      "origin",
      "https://github.com/other/repo.git"
    ]);
    const config = makeConfig(root, targetDir, {
      sonarToken: undefined,
      githubToken: undefined
    });

    const mismatchedOrigin = await runPreflight({
      config,
      env: { PATH: process.env.PATH ?? "", HOME: root },
      fetchFn: () => Promise.reject(new Error("network down")),
      runCommand: (cmd, args) => {
        if (cmd === "git" && args.includes("--version")) {
          return Promise.resolve({ stdout: "", stderr: "git failed", exitCode: 1 });
        }
        return execCommand(cmd, args);
      },
      statfs: () => {
        throw new Error("statfs unsupported");
      },
      crewRepoDir: root
    });

    const byName = new Map(mismatchedOrigin.checks.map((c) => [c.name, c]));
    expect(byName.get("git")?.status).toBe("FAIL");
    expect(byName.get("target_repo_dir")?.status).toBe("FAIL");
    expect(byName.get("sonarqube")?.status).toBe("FAIL");
    expect(byName.get("github")?.status).toBe("FAIL");
    expect(byName.get("disk_space")?.status).toBe("FAIL");

    const missingDirReport = await runPreflight({
      config: makeConfig(root, join(root, "does-not-exist")),
      env: { PATH: process.env.PATH ?? "", HOME: root },
      fetchFn: () => Promise.reject(new Error("offline")),
      statfs: () => ({ bavail: 4096, bsize: 1024 * 1024 }),
      crewRepoDir: targetDir
    });
    const missingMap = new Map(missingDirReport.checks.map((c) => [c.name, c]));
    expect(missingMap.get("target_repo_dir")?.status).toBe("FAIL");
    expect(missingMap.get("sonarqube")?.status).toBe("FAIL");
    expect(missingMap.get("github")?.status).toBe("FAIL");

    // Plain existing non-git dir + missing base branch + throwing git/tirion commands
    const plainDir = join(root, "plain-not-git");
    mkdirSync(plainDir, { recursive: true });
    const nonGitReport = await runPreflight({
      config: makeConfig(root, plainDir, { tirionCommand: "nonexistent-binary-xyz" }),
      env: { PATH: process.env.PATH ?? "", HOME: root },
      fetchFn: () => Promise.resolve(jsonRes({ component: { key: "x" } })),
      runCommand: (cmd, args) => {
        if (cmd === "git" && args.includes("--version")) {
          return Promise.reject(new Error("git spawn error"));
        }
        return Promise.resolve({ stdout: "", stderr: "not a repo", exitCode: 128 });
      },
      statfs: () => ({ bavail: 4096, bsize: 1024 * 1024 }),
      crewRepoDir: root
    });
    const nonGitMap = new Map(nonGitReport.checks.map((c) => [c.name, c]));
    expect(nonGitMap.get("git")?.status).toBe("FAIL");
    expect(nonGitMap.get("target_repo_dir")?.status).toBe("FAIL");
    expect(nonGitMap.get("tirion_smoke")?.status).toBe("FAIL");

    const badBranchReport = await runPreflight({
      config: makeConfig(root, targetDir, {
        targetRepo: "other/repo",
        targetBaseBranch: "nonexistent-branch"
      }),
      env: { PATH: process.env.PATH ?? "", HOME: root },
      fetchFn: () => Promise.resolve(jsonRes({ errors: [{ msg: "err" }] }, 404)),
      tirionBaseArgs: ["nonexistent.mjs"],
      statfs: () => ({ bavail: 4096, bsize: 1024 * 1024 }),
      crewRepoDir: targetDir
    });
    const badBranchMap = new Map(badBranchReport.checks.map((c) => [c.name, c]));
    expect(badBranchMap.get("config")?.status).toBe("FAIL");
    expect(badBranchMap.get("target_repo_dir")?.status).toBe("FAIL");

    // Adversarial ~50k trailing slash URL on ensureNightShiftLabel + runPreflight
    const slashBase = `https://api.github.com${"/".repeat(50_000)}`;
    const seenUrls: string[] = [];
    const labelRes = await ensureNightShiftLabel({
      targetRepo: "acme/widget",
      githubToken: "gh-tok",
      githubBaseUrl: slashBase,
      fetchFn: (url) => {
        seenUrls.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
        return Promise.resolve(jsonRes({ name: "night-shift" }, 200));
      }
    });
    expect(labelRes.status).toBe("PASS");
    expect(seenUrls[0]).toBe("https://api.github.com/repos/acme/widget/labels/night-shift");
  });
});

