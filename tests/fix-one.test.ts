import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { execCommand, runGit } from "../src/exec.js";
import { parseFixOneArgs, runFixOne } from "../src/fix-one.js";

const STUB_CLI = resolve("tests/fixtures/tirion-stub.mjs");

async function initTempRepo(root: string): Promise<string> {
  const repoDir = join(root, "target-repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(
    join(repoDir, "src", "target.ts"),
    "export function answer(): number {\n  const unused = 1;\n  return 2;\n}\n",
    "utf8"
  );
  await runGit(execCommand, repoDir, ["init", "-b", "main"]);
  await runGit(execCommand, repoDir, ["config", "user.email", "test@example.com"]);
  await runGit(execCommand, repoDir, ["config", "user.name", "Test User"]);
  await runGit(execCommand, repoDir, ["add", "."]);
  await runGit(execCommand, repoDir, ["commit", "-m", "initial"]);
  return repoDir;
}

describe("fix-one CLI entrypoint", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "night-crew-fixone-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates CLI arguments", () => {
    expect(parseFixOneArgs(["SQ-10"])).toBe("SQ-10");
    expect(() => parseFixOneArgs([])).toThrow("Usage: npm run fix-one");
    expect(() => parseFixOneArgs(["   "])).toThrow("Usage: npm run fix-one");
  });

  it("fetches one issue, fixes it in a worktree, prints diff, and never pushes or opens a PR", async () => {
    const root = makeRoot();
    const repoDir = await initTempRepo(root);
    const printed: string[] = [];
    const urls: string[] = [];

    const config = loadConfig(
      {
        TARGET_REPO: "acme/app",
        TARGET_REPO_DIR: repoDir,
        NIGHT_CREW_STATE_DIR: join(root, "state"),
        NIGHT_CREW_RUNS_DIR: join(root, "runs"),
        NIGHT_CREW_WORKSPACES_DIR: join(root, "workspaces"),
        SONAR_TOKEN: "sqp_test",
        TIRION_COMMAND: process.execPath
      },
      root
    );

    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      if (url.includes("/api/issues/search")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              issues: [
                {
                  key: "SQ-77",
                  rule: "typescript:S1481",
                  type: "CODE_SMELL",
                  severity: "MINOR",
                  component: "acme_app:src/target.ts",
                  line: 2,
                  effort: "5min",
                  message: "Remove unused variable"
                }
              ]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        );
      }
      if (url.includes("/api/rules/show")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rule: { htmlDesc: "<p>Remove unused variables.</p>" }
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        );
      }
      throw new Error(`Unexpected HTTP call (must not touch GitHub): ${url}`);
    };

    const res = await runFixOne({
      issueKey: "SQ-77",
      config,
      fetchFn: fakeFetch,
      tirionBaseArgs: [STUB_CLI],
      writeOutput: (text) => {
        printed.push(text);
      }
    });

    expect(res.fix.status).toBe("fixed");
    expect(res.diff).toContain("-  const unused = 1;");
    expect(printed.join("\n")).toContain('"status": "fixed"');
    expect(urls.every((u) => !u.includes("github.com"))).toBe(true);

    const noTokenConfig = loadConfig({}, root);
    await expect(
      runFixOne({ issueKey: "SQ-77", config: noTokenConfig })
    ).rejects.toThrow("SONAR_TOKEN is required");

    const failedFix = await runFixOne({
      issueKey: "SQ-77",
      config: {
        ...loadConfig(
          {
            TARGET_REPO: "acme/app",
            TARGET_REPO_DIR: repoDir,
            NIGHT_CREW_STATE_DIR: join(root, "state-fail"),
            NIGHT_CREW_RUNS_DIR: join(root, "runs-fail"),
            NIGHT_CREW_WORKSPACES_DIR: join(root, "workspaces"),
            SONAR_TOKEN: "sqp_test",
            TIRION_COMMAND: process.execPath
          },
          root
        ),
        maxDiffLines: 0
      },
      fetchFn: fakeFetch,
      tirionBaseArgs: [STUB_CLI],
      writeOutput: () => {}
    });
    expect(failedFix.fix.status).toBe("rejected");
    expect(failedFix.diff).toBe("");
  });
});

