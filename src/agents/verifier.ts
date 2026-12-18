import type { FixerResult } from "./fixer.js";

/**
 * Verifier agent interface: runs build, lint, tests, and local checks on a fix.
 * Typed stub only.
 */
export interface VerificationInput {
  readonly fix: FixerResult;
  readonly worktreePath: string;
}

export interface VerificationResult {
  readonly issueKey: string;
  readonly passed: boolean;
  readonly checks: readonly {
    readonly name: string;
    readonly passed: boolean;
    readonly summary?: string;
  }[];
}

export interface VerifierAgent {
  readonly role: "verifier";
  verify(input: VerificationInput): Promise<VerificationResult>;
}

