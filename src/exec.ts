import { execFile } from "node:child_process";

export interface CommandRunOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly shell?: boolean;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: CommandRunOptions
) => Promise<CommandResult>;

function normalizeExitCode(code: unknown): number {
  return typeof code === "number" && Number.isInteger(code) ? code : 1;
}

/**
 * Default non-shell process runner built on child_process.execFile.
 */
export const execCommand: CommandRunner = (
  command,
  args,
  options = {}
): Promise<CommandResult> =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.timeoutMs !== undefined
          ? { timeout: options.timeoutMs }
          : {}),
        ...(options.shell !== undefined ? { shell: options.shell } : {}),
        maxBuffer: 10 * 1024 * 1024,
        encoding: "utf8"
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const errWithCode = error as NodeJS.ErrnoException & {
          code?: unknown;
        };
        if (errWithCode.code === "ENOENT") {
          reject(
            error instanceof Error
              ? error
              : new Error(`Command not found: ${command}`)
          );
          return;
        }
        resolve({
          exitCode: normalizeExitCode(errWithCode.code),
          stdout,
          stderr: stderr || error.message
        });
      }
    );
  });

/**
 * Run a git command targeting `repoDir` and throw on non-zero exit.
 */
export async function runGit(
  runCommand: CommandRunner,
  repoDir: string,
  args: readonly string[],
  timeoutMs = 30_000
): Promise<CommandResult> {
  const result = await runCommand("git", ["-C", repoDir, ...args], {
    timeoutMs
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${String(result.exitCode)}): ${result.stderr.trim() || result.stdout.trim()}`
    );
  }
  return result;
}

