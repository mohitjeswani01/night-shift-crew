import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { execCommand, runGit, type CommandRunner } from "./exec.js";
import { createTirionFixer } from "./fixer.js";
import type { HttpFetch } from "./http.js";
import { JsonlStepLogger } from "./logger.js";
import { createSonarScout } from "./scout.js";
import type { CrewConfig } from "./types.js";
import type { FixerResult } from "./agents/fixer.js";

export interface FixOneOptions {
  readonly issueKey: string;
  readonly config?: CrewConfig;
  readonly fetchFn?: HttpFetch;
  readonly runCommand?: CommandRunner;
  readonly sonarBaseUrl?: string;
  readonly tirionBaseArgs?: readonly string[];
  readonly writeOutput?: (text: string) => void;
}

export interface FixOneResult {
  readonly issueKey: string;
  readonly fix: FixerResult;
  readonly diff: string;
}

export function parseFixOneArgs(argv: readonly string[]): string {
  const issueKey = argv[0]?.trim();
  if (!issueKey) {
    throw new Error("Usage: npm run fix-one -- <sonarIssueKey>");
  }
  return issueKey;
}

/**
 * Fetch a single SonarQube issue, run the Tirion fixer in an isolated worktree,
 * and return/print the diff without pushing or opening a PR.
 */
export async function runFixOne(options: FixOneOptions): Promise<FixOneResult> {
  const config = options.config ?? loadConfig();
  if (!config.sonarToken) {
    throw new Error("SONAR_TOKEN is required to fetch the SonarQube issue");
  }

  const runCommand = options.runCommand ?? execCommand;
  const write =
    options.writeOutput ??
    ((text: string) => {
      process.stdout.write(`${text}\n`);
    });

  const scout = createSonarScout({
    sonarToken: config.sonarToken,
    sonarOrg: config.sonarOrg,
    sonarProjectKey: config.sonarTargetProjectKey,
    ...(options.sonarBaseUrl !== undefined
      ? { baseUrl: options.sonarBaseUrl }
      : {}),
    ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {})
  });

  const candidate = await scout.fetchIssueByKey(options.issueKey);
  const ruleDescription = await scout.fetchRuleDescription(candidate.rule);

  const logger = new JsonlStepLogger({ runsDir: config.runsDir });
  const fixer = createTirionFixer({
    targetRepoDir: config.targetRepoDir,
    workspacesDir: config.workspacesDir,
    stateDir: config.stateDir,
    baseBranch: config.targetBaseBranch,
    maxFilesPerFix: config.maxFilesPerFix,
    maxDiffLines: config.maxDiffLines,
    jobTimeoutMin: config.jobTimeoutMin,
    tirionCommand: config.tirionCommand,
    ...(options.tirionBaseArgs !== undefined
      ? { tirionBaseArgs: options.tirionBaseArgs }
      : {}),
    tirionProvider: config.tirionProvider,
    tirionModel: config.tirionModel,
    ...(config.targetTestCommand !== undefined
      ? { targetTestCommand: config.targetTestCommand }
      : {}),
    logger,
    runCommand
  });

  const fix = await fixer.applyFix({
    jobId: `fix-one-${candidate.issueKey}`,
    issueKey: candidate.issueKey,
    rule: candidate.rule,
    message: candidate.message,
    filePath: candidate.filePath,
    ...(candidate.line !== undefined ? { line: candidate.line } : {}),
    ...(ruleDescription !== undefined ? { ruleDescription } : {})
  });

  let diff = "";
  if (fix.status === "fixed") {
    const diffRes = await runGit(runCommand, fix.worktreePath, ["diff"]);
    diff = diffRes.stdout;
  }

  write(
    JSON.stringify(
      {
        issueKey: candidate.issueKey,
        status: fix.status,
        branchName: fix.branchName,
        worktreePath: fix.worktreePath,
        changedFiles: fix.changedFiles,
        diffLines: fix.diffLines,
        summary: fix.summary,
        ...(fix.reason !== undefined ? { reason: fix.reason } : {})
      },
      null,
      2
    )
  );
  if (diff.trim().length > 0) {
    write(diff);
  }

  return { issueKey: candidate.issueKey, fix, diff };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const issueKey = parseFixOneArgs(process.argv.slice(2));
  await runFixOne({ issueKey });
}
