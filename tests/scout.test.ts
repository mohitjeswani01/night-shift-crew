import { describe, expect, it } from "vitest";
import { HttpApiError } from "../src/http.js";
import { createSonarScout } from "../src/scout.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  });
}

describe("SonarQube Scout", () => {
  it("paginates issues, skips ledger/open-PR items, and retries rate limits", async () => {
    const requestedUrls: string[] = [];
    const sleepCalls: number[] = [];
    let page1Calls = 0;

    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);

      if (url.includes("p=1")) {
        page1Calls += 1;
        if (page1Calls === 1) {
          return Promise.resolve(
            new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "1" }
            })
          );
        }
        return Promise.resolve(
          jsonResponse({
            paging: { pageIndex: 1, pageSize: 100, total: 102 },
            issues: [
              ...Array.from({ length: 99 }, (_, idx) => ({
                key: `SQ-SKIP-${String(idx)}`,
                rule: "ts:S1",
                type: "CODE_SMELL",
                severity: "MINOR",
                component: "proj:src/a.ts",
                message: "skip"
              })),
              {
                key: "SQ-OPEN-PR",
                rule: "ts:S1",
                type: "CODE_SMELL",
                severity: "MINOR",
                component: "proj:src/open.ts",
                message: "already pr"
              }
            ]
          })
        );
      }

      return Promise.resolve(
        jsonResponse({
          paging: { pageIndex: 2, pageSize: 100, total: 102 },
          issues: [
            {
              key: "SQ-NEW-1",
              rule: "typescript:S1481",
              type: "BUG",
              severity: "MAJOR",
              component: "proj:src/app.ts",
              line: 14,
              effort: "10min",
              message: "Fix bug",
              flows: [{ locations: [{ component: "proj:src/app.ts" }] }]
            },
            {
              key: "SQ-NEW-2",
              rule: "typescript:S2000",
              type: "VULNERABILITY",
              severity: "CRITICAL",
              component: "proj:src/auth.ts",
              line: 8,
              effort: "20min",
              message: "Multi-file taint",
              flows: [{ locations: [{ component: "proj:src/other.ts" }] }]
            }
          ]
        })
      );
    };

    const ledgerKeys = new Set(
      Array.from({ length: 99 }, (_, idx) => `SQ-SKIP-${String(idx)}`)
    );

    const scout = createSonarScout({
      sonarToken: "sqp_test",
      sonarOrg: "org",
      sonarProjectKey: "proj",
      ledger: { hasIssue: (key) => ledgerKeys.has(key) },
      openPrIssueKeys: async () => Promise.resolve(new Set(["SQ-OPEN-PR"])),
      fetchFn: fakeFetch,
      sleep: (ms) => {
        sleepCalls.push(ms);
        return Promise.resolve();
      },
      clock: () => new Date("2026-12-19T02:00:00.000Z")
    });

    const result = await scout.discover({
      projectKey: "proj",
      organization: "org",
      maxIssues: 5
    });

    expect(sleepCalls).toEqual([1000]);
    expect(requestedUrls).toHaveLength(3);
    expect(result.totalFetched).toBe(102);
    expect(result.skippedInLedger).toBe(100);
    expect(result.scannedAt).toBe("2026-12-19T02:00:00.000Z");
    expect(result.issues).toHaveLength(2);
    expect(result.issues[0]).toMatchObject({
      issueKey: "SQ-NEW-1",
      type: "BUG",
      filePath: "src/app.ts",
      line: 14,
      multiFileFlow: false
    });
    expect(result.issues[1]).toMatchObject({
      issueKey: "SQ-NEW-2",
      type: "VULNERABILITY",
      multiFileFlow: true
    });
  });

  it("fetches single issues and stripped rule descriptions, and surfaces HTTP errors", async () => {
    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("issues=SQ-404")) {
        return Promise.resolve(jsonResponse({ issues: [] }));
      }
      if (url.includes("/api/issues/search")) {
        return Promise.resolve(
          jsonResponse({
            issues: [
              {
                key: "SQ-42",
                rule: "typescript:S1481",
                type: "CODE_SMELL",
                severity: "MINOR",
                component: "proj:src/mod.ts",
                line: 3,
                effort: "5min",
                message: "Remove unused"
              }
            ]
          })
        );
      }
      if (url.includes("typescript%3AS1481") || url.includes("typescript:S1481")) {
        return Promise.resolve(
          jsonResponse({
            rule: {
              htmlDesc: "<p>Unused <code>local</code> variables should be removed.</p>"
            }
          })
        );
      }
      return Promise.resolve(new Response("unauthorized", { status: 401 }));
    };

    const scout = createSonarScout({
      sonarToken: "sqp_test",
      sonarOrg: "org",
      sonarProjectKey: "proj",
      fetchFn: fakeFetch
    });

    const single = await scout.fetchIssueByKey("SQ-42");
    expect(single.filePath).toBe("src/mod.ts");

    const desc = await scout.fetchRuleDescription("typescript:S1481");
    expect(desc).toBe("Unused local variables should be removed.");

    await expect(scout.fetchIssueByKey("SQ-404")).rejects.toThrow(
      "SonarQube issue not found: SQ-404"
    );
    await expect(scout.fetchRuleDescription("bad:rule")).rejects.toThrow(
      HttpApiError
    );
  });

  it("handles empty batches, malformed records, static openPrIssueKeys, backoff without retry-after, and missing rule desc", async () => {
    const sleepCalls: number[] = [];
    let attempt = 0;

    const fakeFetch: typeof fetch = (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/rules/show")) {
        return Promise.resolve(jsonResponse({ rule: { mdDesc: "   " } }));
      }
      if (url.includes("max-stop")) {
        return Promise.resolve(
          jsonResponse({
            paging: { total: 5 },
            issues: [
              { key: "INVALID_ONLY" },
              {
                key: "SQ-1",
                rule: "r1",
                type: "UNKNOWN_TYPE",
                severity: "UNKNOWN_SEV",
                component: "no_colon_path",
                message: "m1"
              },
              {
                key: "SQ-2",
                rule: "r2",
                type: "CODE_SMELL",
                severity: "INFO",
                component: "p:src/b.ts",
                message: "m2"
              }
            ]
          })
        );
      }

      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(new Response("busy", { status: 503 }));
      }
      return Promise.resolve(jsonResponse({ issues: [] }));
    };

    const scout = createSonarScout({
      sonarToken: "sqp_test",
      sonarOrg: "org",
      sonarProjectKey: "proj",
      openPrIssueKeys: new Set(["SQ-OPEN"]),
      fetchFn: fakeFetch,
      sleep: (ms) => {
        sleepCalls.push(ms);
        return Promise.resolve();
      }
    });

    const emptyRes = await scout.discover({
      projectKey: "proj",
      organization: "org",
      maxIssues: 3
    });
    expect(emptyRes.issues).toEqual([]);
    expect(sleepCalls).toEqual([500]);

    const cappedRes = await scout.discover({
      projectKey: "max-stop",
      organization: "org",
      maxIssues: 1
    });
    expect(cappedRes.issues).toHaveLength(1);
    expect(cappedRes.issues[0]).toMatchObject({
      issueKey: "SQ-1",
      type: "CODE_SMELL",
      severity: "MINOR",
      filePath: "no_colon_path"
    });

    expect(await scout.fetchRuleDescription("r-empty")).toBeUndefined();
  });
});

