import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FixerAgent, FixerIssueInput, FixerResult } from "../src/agents/fixer.js";
import type { CommandRunner } from "../src/exec.js";
import { JsonlStepLogger } from "../src/logger.js";
import {
  PushGuardError,
  assertNightshiftPushBranch,
  createSonarVerifier
} from "../src/verifier.js";

function makeIssue(): FixerIssueInput {
  return {
    jobId: "job-1",
    issueKey: "SQ-10",
    rule: "typescript:S1481",
    message: "Remove unused variable",
    filePath: "src/target.ts",
    line: 2
  };
}

function makeFix(): FixerResult {
  return {
    status: "fixed",
    issueKey: "SQ-10",
    branchName: "nightshift/fix-SQ-10",
    worktreePath: "/tmp/ws/SQ-10",
    changedFiles: ["src/target.ts"],
    diffLines: 1,
    summary: "Removed unused variable"
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("SonarQube Verifier", () => {
  it("pushes, opens a labelled PR, polls pending->OK gate, comments, and never merges", async () => {
    const gitCalls: string[] = [];
    const apiCalls: Array<{ method: string; url: string; body?: string }> = [];
    let gatePoll = 0;

    const fakeRun: CommandRunner = (_cmd, args) => {
      gitCalls.push(args.join(" "));
      if (args.includes("status")) {
        return Promise.resolve({
          exitCode: 0,
          stdout: " M src/target.ts\n",
          stderr: ""
        });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    };

    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      apiCalls.push({
        method,
        url,
        ...(bodyStr !== undefined ? { body: bodyStr } : {})
      });

      if (url.includes("/pulls?") && method === "GET") {
        return Promise.resolve(jsonRes([]));
      }
      if (url.endsWith("/pulls") && method === "POST") {
        return Promise.resolve(
          jsonRes({ number: 7, html_url: "https://github.com/acme/app/pull/7" })
        );
      }
      if (url.includes("/labels") && method === "POST") {
        return Promise.resolve(jsonRes([{ name: "night-shift" }]));
      }
      if (url.includes("/api/qualitygates/project_status")) {
        gatePoll += 1;
        if (gatePoll === 1) {
          return Promise.resolve(new Response("not ready", { status: 404 }));
        }
        return Promise.resolve(
          jsonRes({
            projectStatus: {
              status: "OK",
              conditions: [{ metricKey: "new_bugs", status: "OK" }]
            }
          })
        );
      }
      if (url.includes("/comments") && method === "POST") {
        return Promise.resolve(jsonRes({ id: 99 }));
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const dummyFixer: FixerAgent = {
      role: "fixer",
      applyFix: () => Promise.resolve(makeFix())
    };

    let nowMs = 0;
    const verifier = createSonarVerifier({
      targetRepo: "acme/app",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_app",
      sonarToken: "sqp_test",
      githubToken: "ghp_test",
      gatePollIntervalMs: 50,
      gateTimeoutMs: 500,
      fetchFn: fakeFetch,
      runCommand: fakeRun,
      sleep: (ms) => {
        nowMs += ms;
        return Promise.resolve();
      },
      clock: () => nowMs
    });

    const res = await verifier.verify({
      issue: { ...makeIssue(), runId: "run-pr-test" },
      fix: makeFix(),
      fixer: dummyFixer
    });

    expect(res.status).toBe("passed");
    expect(res.prNumber).toBe(7);
    expect(res.retried).toBe(false);
    expect(gitCalls.some((c) => c.includes("push -u origin nightshift/fix-SQ-10"))).toBe(true);
    expect(apiCalls.some((c) => c.url.includes("/merge"))).toBe(false);
    expect(apiCalls.find((c) => c.url.includes("/labels"))?.body).toContain("night-shift");
    expect(apiCalls.find((c) => c.url.includes("/comments"))?.body).toContain("Ready for human review");

    const prCreateBody = apiCalls.find((c) => c.method === "POST" && c.url.endsWith("/pulls"))?.body ?? "";
    expect(prCreateBody).toContain(
      "https://sonarcloud.io/project/issues?id=acme_app&open=SQ-10"
    );
    expect(prCreateBody).toContain("typescript:S1481");
    expect(prCreateBody).toContain("src/target.ts:2");
    expect(prCreateBody).toContain("run-pr-test");
    expect(prCreateBody).toContain("job-1");
    expect(prCreateBody).toContain(
      "Opened by Tech Debt Night Crew (built with Tirion, running on Omega). Never merged automatically. A human decides."
    );
  });

  it("reuses existing open PR idempotently and retries once on gate failure before passing", async () => {
    const retryPrompts: Array<string | undefined> = [];
    let gatePoll = 0;

    const fakeRun: CommandRunner = () =>
      Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });

    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";

      if (url.includes("/pulls?") && method === "GET") {
        return Promise.resolve(
          jsonRes([
            {
              number: 12,
              html_url: "https://github.com/acme/app/pull/12",
              labels: [{ name: "night-shift" }]
            }
          ])
        );
      }
      if (url.includes("/api/qualitygates/project_status")) {
        gatePoll += 1;
        if (gatePoll === 1) {
          return Promise.resolve(
            jsonRes({
              projectStatus: {
                status: "ERROR",
                conditions: [
                  {
                    metricKey: "new_violations",
                    status: "ERROR",
                    actualValue: "1",
                    errorThreshold: "0"
                  }
                ]
              }
            })
          );
        }
        return Promise.resolve(
          jsonRes({ projectStatus: { status: "OK", conditions: [] } })
        );
      }
      if (url.includes("/comments") && method === "POST") {
        return Promise.resolve(jsonRes({ id: 100 }));
      }
      throw new Error(`Unexpected call: ${method} ${url}`);
    };

    const retryFixer: FixerAgent = {
      role: "fixer",
      applyFix: (issue) => {
        retryPrompts.push(issue.retryFeedback);
        return Promise.resolve(makeFix());
      }
    };

    const verifier = createSonarVerifier({
      targetRepo: "acme/app",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_app",
      sonarToken: "sqp_test",
      githubToken: "ghp_test",
      fetchFn: fakeFetch,
      runCommand: fakeRun
    });

    const res = await verifier.verify({
      issue: makeIssue(),
      fix: makeFix(),
      fixer: retryFixer
    });

    expect(res.status).toBe("passed");
    expect(res.prNumber).toBe(12);
    expect(res.retried).toBe(true);
    expect(retryPrompts).toHaveLength(1);
    expect(retryPrompts[0]).toContain("new_violations");
  });

  it("comments honestly and closes the PR when gate still fails after retry or times out", async () => {
    const closedPrBodies: string[] = [];
    const comments: string[] = [];

    const fakeRun: CommandRunner = () =>
      Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });

    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const bodyStr = typeof init?.body === "string" ? init.body : "";

      if (url.includes("/pulls?") && method === "GET") {
        return Promise.resolve(
          jsonRes([
            {
              number: 21,
              html_url: "https://github.com/acme/app/pull/21",
              labels: [{ name: "night-shift" }]
            }
          ])
        );
      }
      if (url.includes("/api/qualitygates/project_status")) {
        return Promise.resolve(
          jsonRes({
            projectStatus: {
              status: "ERROR",
              conditions: [{ metricKey: "new_coverage", status: "ERROR" }]
            }
          })
        );
      }
      if (url.includes("/comments") && method === "POST") {
        comments.push(bodyStr);
        return Promise.resolve(jsonRes({ id: 201 }));
      }
      if (url.endsWith("/pulls/21") && method === "PATCH") {
        closedPrBodies.push(bodyStr);
        return Promise.resolve(jsonRes({ number: 21, state: "closed" }));
      }
      throw new Error(`Unexpected call: ${method} ${url}`);
    };

    const verifier = createSonarVerifier({
      targetRepo: "acme/app",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_app",
      sonarToken: "sqp_test",
      githubToken: "ghp_test",
      fetchFn: fakeFetch,
      runCommand: fakeRun
    });

    const stillFailing = await verifier.verify({
      issue: makeIssue(),
      fix: makeFix(),
      fixer: {
        role: "fixer",
        applyFix: () => Promise.resolve(makeFix())
      }
    });

    expect(stillFailing.status).toBe("failed");
    expect(stillFailing.retried).toBe(true);
    expect(closedPrBodies[0]).toContain("closed");
    expect(comments[0]).toContain("closing PR");

    // Also verify when retry itself fails, PR is closed honestly.
    const retryFails = await verifier.verify({
      issue: makeIssue(),
      fix: makeFix(),
      fixer: {
        role: "fixer",
        applyFix: () =>
          Promise.resolve({
            ...makeFix(),
            status: "rejected",
            reason: "max_diff_lines_exceeded"
          })
      }
    });
    expect(retryFails.status).toBe("failed");
    expect(retryFails.reason).toBe("max_diff_lines_exceeded");
  });

  it("closes PR honestly on quality gate polling timeout", async () => {
    let nowMs = 0;
    const closedUrls: string[] = [];

    const verifier = createSonarVerifier({
      targetRepo: "acme/app",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_app",
      sonarToken: "sqp_test",
      githubToken: "ghp_test",
      gatePollIntervalMs: 100,
      gateTimeoutMs: 150,
      sleep: (ms) => {
        nowMs += ms;
        return Promise.resolve();
      },
      clock: () => nowMs,
      runCommand: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
      fetchFn: (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        if (url.includes("/pulls?")) {
          return Promise.resolve(
            jsonRes([
              {
                number: 33,
                html_url: "https://github.com/acme/app/pull/33",
                labels: [{ name: "night-shift" }]
              }
            ])
          );
        }
        if (url.includes("/api/qualitygates/project_status")) {
          return Promise.resolve(jsonRes({ projectStatus: { status: "NONE" } }));
        }
        if (url.includes("/comments")) {
          return Promise.resolve(jsonRes({ id: 300 }));
        }
        if (method === "PATCH") {
          closedUrls.push(url);
          return Promise.resolve(jsonRes({ state: "closed" }));
        }
        throw new Error(`Unexpected: ${url}`);
      }
    });

    const result = await verifier.verify({
      issue: makeIssue(),
      fix: makeFix(),
      fixer: { role: "fixer", applyFix: () => Promise.resolve(makeFix()) }
    });
    expect(result.status).toBe("failed");
    expect(result.gateStatus).toBe("TIMEOUT");
    expect(result.reason).toBe("quality_gate_timeout");
    expect(closedUrls).toHaveLength(1);
  });

  it("propagates unexpected SonarQube API errors and handles empty condition arrays", async () => {
    const verifier = createSonarVerifier({
      targetRepo: "acme/app",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_app",
      sonarToken: "sqp_test",
      githubToken: "ghp_test",
      runCommand: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
      fetchFn: (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/pulls?")) {
          return Promise.resolve(
            jsonRes([{ number: 40, html_url: "https://github.com/acme/app/pull/40" }])
          );
        }
        return Promise.resolve(new Response("server crash", { status: 500 }));
      }
    });

    await expect(
      verifier.verify({
        issue: makeIssue(),
        fix: makeFix(),
        fixer: { role: "fixer", applyFix: () => Promise.resolve(makeFix()) }
      })
    ).rejects.toThrow("HTTP 500");

    const emptyCondVerifier = createSonarVerifier({
      targetRepo: "acme/app",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_app",
      sonarToken: "sqp_test",
      githubToken: "ghp_test",
      runCommand: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
      fetchFn: (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/pulls?")) {
          return Promise.resolve(
            jsonRes([{ number: 41, html_url: "https://github.com/acme/app/pull/41" }])
          );
        }
        if (url.includes("/api/qualitygates/project_status")) {
          return Promise.resolve(jsonRes({ projectStatus: { status: "WARN" } }));
        }
        if (url.includes("/comments")) {
          return Promise.resolve(jsonRes({ id: 401 }));
        }
        return Promise.resolve(jsonRes({ state: "closed" }));
      }
    });

    const warnRes = await emptyCondVerifier.verify({
      issue: makeIssue(),
      fix: makeFix(),
      fixer: { role: "fixer", applyFix: () => Promise.resolve(makeFix()) }
    });
    expect(warnRes.status).toBe("failed");
    expect(warnRes.gateStatus).toBe("WARN");
  });

  it("refuses to push, force-push, or delete non-nightshift branches and logs the refusal", async () => {
    expect(() => {
      assertNightshiftPushBranch("nightshift/fix-SQ-1", "main");
    }).not.toThrow();

    for (const bad of ["main", "master", "feature/other", "nightshift/", "nightshift/a:main", "-bad", "nightshift/a\n"]) {
      expect(() => {
        assertNightshiftPushBranch(bad, "main");
      }).toThrow(PushGuardError);
    }

    const runsDir = mkdtempSync(join(tmpdir(), "night-crew-guard-"));
    try {
      const logger = new JsonlStepLogger({ runsDir, fileName: "guard.jsonl" });
      let gitCalled = false;
      const verifier = createSonarVerifier({
        targetRepo: "acme/app",
        targetBaseBranch: "main",
        sonarProjectKey: "acme_app",
        sonarToken: "sqp_test",
        githubToken: "ghp_test",
        logger,
        runCommand: () => {
          gitCalled = true;
          return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
        },
        fetchFn: () => {
          throw new Error("must not call GitHub API when push guard refuses");
        }
      });

      await expect(
        verifier.verify({
          issue: makeIssue(),
          fix: { ...makeFix(), branchName: "main" },
          fixer: { role: "fixer", applyFix: () => Promise.resolve(makeFix()) }
        })
      ).rejects.toThrow(PushGuardError);

      expect(gitCalled).toBe(false);
      const logContent = readFileSync(logger.logFilePath, "utf8");
      expect(logContent).toContain("verifier.push_refused");
      expect(logContent).toContain("main");
    } finally {
      rmSync(runsDir, { recursive: true, force: true });
    }
  });

  it("records retryCount=1 before retry push, skips second retry on resume, and re-applies missing night-shift label", async () => {
    const order: string[] = [];
    let labelPosts = 0;

    const verifier = createSonarVerifier({
      targetRepo: "acme/app",
      targetBaseBranch: "main",
      sonarProjectKey: "acme_app",
      sonarToken: "sqp_test",
      githubToken: "ghp_test",
      runCommand: (_cmd, args) => {
        if (args.includes("push")) {
          order.push("push");
        }
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      },
      fetchFn: (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const method = init?.method ?? "GET";
        if (url.includes("/pulls?") && method === "GET") {
          return Promise.resolve(
            jsonRes([
              {
                number: 55,
                html_url: "https://github.com/acme/app/pull/55",
                labels: []
              }
            ])
          );
        }
        if (url.includes("/labels") && method === "POST") {
          labelPosts += 1;
          return Promise.resolve(jsonRes({}, 201));
        }
        if (url.includes("/api/qualitygates/project_status")) {
          return Promise.resolve(
            jsonRes({
              projectStatus: {
                status: "ERROR",
                conditions: [
                  { metricKey: "bugs", status: "ERROR", actualValue: "1", errorThreshold: "0" }
                ]
              }
            })
          );
        }
        return Promise.resolve(jsonRes({}));
      }
    });

    // First attempt: records retryCount BEFORE retry push, and re-adds missing night-shift label.
    await verifier.verify({
      issue: makeIssue(),
      fix: makeFix(),
      retryCount: 0,
      onRetryStart: () => {
        order.push("record_retry");
      },
      fixer: {
        role: "fixer",
        applyFix: () => {
          order.push("retry_fix");
          return Promise.resolve(makeFix());
        }
      }
    });
    expect(labelPosts).toBe(1);
    expect(order.indexOf("record_retry")).toBeGreaterThan(-1);
    expect(order.indexOf("record_retry")).toBeLessThan(order.lastIndexOf("push"));

    // Resumed attempt with retryCount=1: MUST NOT call fixer.applyFix a second time.
    let secondFixerCalls = 0;
    const resumed = await verifier.verify({
      issue: makeIssue(),
      fix: makeFix(),
      retryCount: 1,
      fixer: {
        role: "fixer",
        applyFix: () => {
          secondFixerCalls += 1;
          return Promise.resolve(makeFix());
        }
      }
    });
    expect(secondFixerCalls).toBe(0);
    expect(resumed.retried).toBe(true);
    expect(resumed.status).toBe("failed");
    expect(labelPosts).toBe(2);
  });
});

