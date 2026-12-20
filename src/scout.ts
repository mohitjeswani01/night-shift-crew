import type {
  ScoutAgent,
  ScoutQuery,
  ScoutResult,
  SonarIssueCandidate,
  SonarIssueType,
  SonarSeverity
} from "./agents/scout.js";
import { fetchJsonWithRetry, type HttpFetch, type SleepFn } from "./http.js";

const SONAR_BASE_URL = "https://sonarcloud.io";

export interface ScoutLedger {
  hasIssue(issueKey: string): boolean | Promise<boolean>;
}

export interface SonarScoutOptions {
  readonly sonarToken: string;
  readonly sonarOrg: string;
  readonly sonarProjectKey: string;
  readonly ledger?: ScoutLedger;
  readonly openPrIssueKeys?: ReadonlySet<string> | (() => Promise<ReadonlySet<string>>);
  readonly baseUrl?: string;
  readonly fetchFn?: HttpFetch;
  readonly sleep?: SleepFn;
  readonly clock?: () => Date;
}

interface SonarSearchIssueRaw {
  readonly key?: string;
  readonly rule?: string;
  readonly type?: string;
  readonly severity?: string;
  readonly component?: string;
  readonly line?: number;
  readonly effort?: string;
  readonly message?: string;
  readonly flows?: ReadonlyArray<{
    readonly locations?: ReadonlyArray<{ readonly component?: string }>;
  }>;
}

interface SonarSearchResponse {
  readonly paging?: {
    readonly pageIndex?: number;
    readonly pageSize?: number;
    readonly total?: number;
  };
  readonly issues?: readonly SonarSearchIssueRaw[];
}

interface SonarRuleShowResponse {
  readonly rule?: {
    readonly htmlDesc?: string;
    readonly mdDesc?: string;
  };
}

function normalizeIssueType(raw: string | undefined): SonarIssueType {
  if (
    raw === "BUG" ||
    raw === "VULNERABILITY" ||
    raw === "SECURITY_HOTSPOT" ||
    raw === "CODE_SMELL"
  ) {
    return raw;
  }
  return "CODE_SMELL";
}

function normalizeSeverity(raw: string | undefined): SonarSeverity {
  if (
    raw === "INFO" ||
    raw === "MINOR" ||
    raw === "MAJOR" ||
    raw === "CRITICAL" ||
    raw === "BLOCKER"
  ) {
    return raw;
  }
  return "MINOR";
}

function extractFilePath(component: string): string {
  const colonIdx = component.indexOf(":");
  return colonIdx === -1 ? component : component.slice(colonIdx + 1);
}

function hasMultiFileFlow(raw: SonarSearchIssueRaw): boolean {
  const primaryComponent = raw.component ?? "";
  for (const flow of raw.flows ?? []) {
    for (const loc of flow.locations ?? []) {
      if (loc.component && loc.component !== primaryComponent) {
        return true;
      }
    }
  }
  return false;
}

function mapRawIssue(raw: SonarSearchIssueRaw): SonarIssueCandidate | undefined {
  if (!raw.key || !raw.rule || !raw.component || !raw.message) {
    return undefined;
  }
  return {
    issueKey: raw.key,
    rule: raw.rule,
    type: normalizeIssueType(raw.type),
    severity: normalizeSeverity(raw.severity),
    component: raw.component,
    filePath: extractFilePath(raw.component),
    ...(typeof raw.line === "number" ? { line: raw.line } : {}),
    ...(typeof raw.effort === "string" ? { effort: raw.effort } : {}),
    message: raw.message,
    multiFileFlow: hasMultiFileFlow(raw)
  };
}

function stripHtml(input: string): string {
  return input
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function resolveOpenPrKeys(
  source: SonarScoutOptions["openPrIssueKeys"]
): Promise<ReadonlySet<string>> {
  if (source === undefined) {
    return new Set();
  }
  return typeof source === "function" ? source() : source;
}

/**
 * Create a SonarQube Cloud ScoutAgent with paginated search, rate-limit retries,
 * and ledger/open-PR deduplication.
 */
export function createSonarScout(options: SonarScoutOptions): ScoutAgent {
  const baseUrl = (options.baseUrl ?? SONAR_BASE_URL).replace(/\/+$/, "");
  const clock = options.clock ?? (() => new Date());
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.sonarToken}`,
    Accept: "application/json"
  };

  async function requestJson<T>(pathAndQuery: string): Promise<T> {
    return fetchJsonWithRetry<T>(
      `${baseUrl}${pathAndQuery}`,
      { headers },
      {
        ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {})
      }
    );
  }

  return {
    role: "scout",

    async discover(query: ScoutQuery): Promise<ScoutResult> {
      const openPrKeys = await resolveOpenPrKeys(options.openPrIssueKeys);
      const issues: SonarIssueCandidate[] = [];
      let totalFetched = 0;
      let skippedInLedger = 0;
      let page = 1;
      const pageSize = 100;

      while (issues.length < query.maxIssues) {
        const params = new URLSearchParams({
          componentKeys: query.projectKey,
          organization: query.organization,
          resolved: "false",
          ps: String(pageSize),
          p: String(page)
        });
        const data = await requestJson<SonarSearchResponse>(
          `/api/issues/search?${params.toString()}`
        );
        const batch = data.issues ?? [];
        if (batch.length === 0) {
          break;
        }
        totalFetched += batch.length;

        for (const raw of batch) {
          const candidate = mapRawIssue(raw);
          if (!candidate) {
            continue;
          }
          const inLedger =
            openPrKeys.has(candidate.issueKey) ||
            (options.ledger !== undefined &&
              (await options.ledger.hasIssue(candidate.issueKey)));
          if (inLedger) {
            skippedInLedger += 1;
            continue;
          }
          issues.push(candidate);
          if (issues.length >= query.maxIssues) {
            break;
          }
        }

        const totalAvailable = data.paging?.total ?? batch.length;
        if (page * pageSize >= totalAvailable || batch.length < pageSize) {
          break;
        }
        page += 1;
      }

      return {
        issues,
        totalFetched,
        skippedInLedger,
        scannedAt: clock().toISOString()
      };
    },

    async fetchIssueByKey(issueKey: string): Promise<SonarIssueCandidate> {
      const params = new URLSearchParams({
        issues: issueKey,
        componentKeys: options.sonarProjectKey,
        organization: options.sonarOrg
      });
      const data = await requestJson<SonarSearchResponse>(
        `/api/issues/search?${params.toString()}`
      );
      const first = data.issues?.[0];
      const mapped = first ? mapRawIssue(first) : undefined;
      if (!mapped) {
        throw new Error(`SonarQube issue not found: ${issueKey}`);
      }
      return mapped;
    },

    async fetchRuleDescription(ruleKey: string): Promise<string | undefined> {
      const params = new URLSearchParams({
        key: ruleKey,
        organization: options.sonarOrg
      });
      const data = await requestJson<SonarRuleShowResponse>(
        `/api/rules/show?${params.toString()}`
      );
      const rawDesc = data.rule?.mdDesc ?? data.rule?.htmlDesc;
      if (!rawDesc) {
        return undefined;
      }
      const cleaned = stripHtml(rawDesc);
      return cleaned.length > 0 ? cleaned : undefined;
    }
  };
}

