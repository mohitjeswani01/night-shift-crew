import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { formatRunSummaryText, loadRunFacts } from "./run-facts.js";

export interface RunSummaryCliArgs {
  readonly runId?: string;
  readonly json: boolean;
}

export function parseRunSummaryArgs(argv: readonly string[]): RunSummaryCliArgs {
  let runId: string | undefined;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      continue;
    }
    if (token === "--json") {
      json = true;
    } else if (token === "--run") {
      const next = argv[i + 1];
      if (!next || next.trim().length === 0) {
        throw new Error("--run requires a runId");
      }
      runId = next.trim();
      i += 1;
    } else {
      throw new Error(`Unknown run:summary option: ${token ?? ""}`);
    }
  }

  return {
    ...(runId !== undefined ? { runId } : {}),
    json
  };
}

export function runSummaryCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): string {
  const args = parseRunSummaryArgs(argv);
  const config = loadConfig(env);
  const facts = loadRunFacts({
    runsDir: config.runsDir,
    stateDir: config.stateDir,
    ...(args.runId !== undefined ? { runId: args.runId } : {}),
    heartbeatIntervalSec: config.heartbeatIntervalSec
  });
  return args.json ? JSON.stringify(facts, null, 2) : formatRunSummaryText(facts);
}

const currentFile = fileURLToPath(import.meta.url);
if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === currentFile
) {
  try {
    process.stdout.write(`${runSummaryCli()}\n`);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  }
}

