# Tech Debt Night Crew

An unattended TypeScript (Node.js 22.18+) agent crew built on **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`) that remediates open **SonarQube Cloud** issues on a target repository overnight by delegating localized edits to headless **Tirion** inside isolated git worktrees. It opens `night-shift`-labelled PRs, polls SonarQube's PR quality gate, retries once on failure, reports honestly in Markdown/HTML, and **never merges**.

---

## Architecture

```mermaid
flowchart LR
  SQ["SonarQube Cloud API"] --> Scout["Scout Agent"]
  Scout --> Planner["Planner Agent (Omega LLM + Hard Guardrails)"]
  Planner --> Fixer["Fixer Agent (Tirion via Omega SubagentSupervisor)"]
  Fixer --> WT["Isolated git worktree (nightshift/fix-issueKey)"]
  WT --> Reviewer["Reviewer Agent (Hard Checks + Omega LLM Gate)"]
  Reviewer --> Verifier["Verifier Agent (PR + SonarQube Quality Gate)"]
  Verifier --> GH["GitHub PR (label: night-shift, never merges)"]
  Verifier --> Reporter["Reporter Agent (Omega LLM + Fact Validator)"]
  Reporter --> Out["runs/reports/runId.md & .html + optional Discord"]

  subgraph Durable["Omega Durable Checkpointing (FileWorkflowRunStore)"]
    direction LR
    S1["1. discovered"] --> S2["2. planned"] --> S3["3. fixed"] --> S4["4. verified"] --> S5["5. pr_opened"] --> S6["6. reported"]
  end

  Scout -.-> S1
  Planner -.-> S2
  Fixer -.-> S3
  Verifier -.-> S4
  GH -.-> S5
  Reporter -.-> S6
```

Each issue executes as a six-step checkpointed Omega workflow (`discovered`, `planned`, `fixed`, `verified`, `pr_opened`, `reported`). Omega's `FileWorkflowRunStore` + `createWorkflowCheckpointer({ durability: "sync" })` is the **single source of truth** for step progress. Our local `jobs.json` stores only metadata (`jobId`, `issueKey`, `branchName`, `runId`/`checkpointId` pointers, and `retryCount`).

---

## Judging Criteria → Repository Map

| Criterion | Where it lives |
| --- | --- |
| **Crash safety & resume** | `src/workflow.ts`, `src/lock.ts`, `src/runner.ts`, `tests/crash-proofs.test.ts`, `src/plug-test.ts` |
| **Real unattended loop** | `src/runner.ts` (`npm start`), `src/stop.ts` (`npm run stop`), `src/status.ts` (`npm run status`) |
| **Honest reporting** | `src/run-facts.ts`, `src/reporter.ts` (`npm run report`), `src/run-summary.ts` (`npm run run:summary`) |
| **Safety & guardrails** | `src/planner.ts` (hard guardrails override LLM), `src/fixer.ts` (env allowlist, file/diff caps), `src/reviewer.ts` (pre-push diff review + hard suppression/secret/test/config checks), `src/verifier.ts` (`nightshift/*` push guard, never merges), `src/preflight.ts` (self-repo refusal) |
| **Omega usage** | `defineWorkflow`, `toolStep`, `FileWorkflowRunStore`, `createWorkflowCheckpointer`, `agent()`, `jsonObjectOutput`, `SubagentSupervisor` / `CommandSubagentRunner` |
| **Tirion delegation** | `src/fixer.ts` (headless `--mode build --access workspace --format result-json` with strict `TIRION_ENV_ALLOWLIST`) |
| **Code quality & CI** | Strict TypeScript, ESLint (`strictTypeChecked`), Vitest v8 coverage ≥ 85%, `.github/workflows/build.yml` (`npm ci --ignore-scripts`, least-privilege `permissions: contents: read`), `sonar-project.properties` |
| **Real run logs** | Committed JSONL logs live in `runs/` (test fixtures in `tests/` are explicitly labelled as fixtures) |

---

## Safety Model

- **PR-only, never merges**: No code path merges PRs or pushes to `main`/`master`/base branches.
- **Push guard**: `assertNightshiftPushBranch` refuses any branch not starting with `nightshift/` and logs `verifier.push_refused`.
- **Self-repo refusal**: `config.ts` and `preflight.ts` refuse to run if `TARGET_REPO` equals `mohitjeswani01/night-shift-crew` (or this crew repo's `origin`).
- **Hard Planner guardrails**: Override the LLM in code — only `CODE_SMELL` and `BUG`, single file, effort ≤ 30 min; `VULNERABILITY` and `SECURITY_HOTSPOT` go straight to **Needs you**.
- **Tirion secret isolation**: `TIRION_ENV_ALLOWLIST` forwards only `PATH`, `HOME`, `USER`, `LANG`, `TERM`, `TMPDIR`, `SHELL`, and `TIRION_HOME`. `GITHUB_TOKEN`, `SONAR_TOKEN`, `DISCORD_WEBHOOK_URL`, and LLM keys are never passed to the child process.
- **Caps & circuit breaker**: Enforces `MAX_JOBS_PER_RUN`, `MAX_FILES_PER_FIX`, `MAX_DIFF_LINES`, `MAX_OPEN_NIGHTSHIFT_PRS`, `MAX_TIRION_CALLS_PER_RUN`, and halts after `MAX_CONSECUTIVE_FAILURES` (default 4) or any fatal auth/quota/model-unavailable error.
- **Kill switch (`STOP`)**: `npm run stop` writes `<stateDir>/STOP`; the runner finishes its in-flight job, runs the Reporter, releases the lock, and exits `0`. `npm start` clears any stale `STOP` file with a logged notice.

---

## Reviewer Quickstart

1. **Install & build**
   ```bash
   npm ci --ignore-scripts
   npm run build
   ```
2. **Configure `.env`** (copy `.env.example` and fill in values — never commit `.env`):
   - `TARGET_REPO`: `owner/name` of a fork or sample target repository (must **not** be `mohitjeswani01/night-shift-crew`).
   - `TARGET_REPO_DIR`: local clean clone of `TARGET_REPO`.
   - `TARGET_BASE_BRANCH`: e.g. `main`.
   - `SONAR_ORG`, `SONAR_TARGET_PROJECT_KEY`: your SonarQube Cloud org and project key.
   - `SONAR_TOKEN`: minimal SonarQube analysis/read token for the target project.
   - `GITHUB_TOKEN`: fine-grained PAT scoped to **only** the target repo with:
     - **Contents**: Read and write (branch pushes)
     - **Pull requests**: Read and write (open/comment/close PRs)
     - **Issues**: Read and write (ensure/apply `night-shift` label)
   - Omega LLM credential: one of `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or `GOOGLE_API_KEY` (optional override `OMEGA_MODEL`).
   - Optional: `DISCORD_WEBHOOK_URL` (HTTPS webhook for morning report summary).
3. **Run preflight & verify in < 10 minutes**:
   ```bash
   npm run preflight
   npm run fix-one -- <sonarIssueKey>   # dry local fix in worktree; never pushes or opens PR
   npm run plug-test                    # real SIGKILL + resume proof with --max-jobs 1
   ```
4. **Target repo disclosure**: Run logs committed in `runs/` document every real target repo, branch, and PR URL honestly. Never fabricate logs or reports.

---

## Pull-the-plug test in 60 seconds

### Automated proof
```bash
npm run plug-test
# Options: --kill-at <step> (default: verified) --kill-when started|completed (default: started) --timeout-min N
```
Spawns the real runner (`dist/runner.js --max-jobs 1`), watches the JSONL log, sends `SIGKILL` at the target step, restarts it, waits for `run.resumed` and `job.completed`, asserts every `(jobId, step)` completed at most once and pre-kill steps were not re-executed, and prints a boxed **evidence block** suitable for screen recording (`exit 0` on `PASS`, `1` on `FAIL`).

> `--stub` swaps in `tests/fixtures/plug-runner-stub.mjs` **only** for automated unit tests — never use `--stub` for a real proof.

### Manual 60-second test
```bash
# Terminal 1: start the real runner for 1 job
npm start -- --max-jobs 1

# Terminal 2: watch logs and kill -9 mid-job (e.g. once "verified" starts)
tail -f runs/*.jsonl
pkill -9 -f "dist/runner.js"

# Terminal 1: restart the runner
npm start -- --max-jobs 1
```
**Expected log lines after restart:**
- `run.lock.stale_taken_over` (dead PID lock taken over cleanly)
- `run.resumed` with `lastCompletedStep`, `stepProgress: "step N/6"`, and `skippedSteps`
- Steps before the kill are **not** re-executed; remaining steps complete once through `reported`.

---

## Run it overnight

```bash
# Linux / WSL (tmux)
tmux new -s nightcrew
npm start -- --duration-hours 6 --max-jobs 10 --cooldown-sec 15
# Detach: Ctrl+B then D

# Or with nohup
nohup npm start -- --duration-hours 6 > nightcrew.out 2>&1 &
```

**Windows / WSL sleep prevention:**
- Set Windows Power & Sleep to **Never** while plugged in, or run `powercfg /change standby-timeout-ac 0`.
- Keep WSL active while the tmux/nohup session runs.

**Day-to-day commands:**
```bash
npm run status                         # read-only: lock PID status, heartbeat age, jobs, tail logs
npm run stop                           # graceful kill switch (writes <stateDir>/STOP)
npm run run:summary                    # prints span, gaps (>15m flagged), heartbeats, 6h verdict
npm run run:summary -- --run <runId> --json
npm run report -- --run <runId>        # regenerate runs/reports/<runId>.md & .html
```

---

## Log Event Reference

All logs are timestamped, secret-redacted JSONL lines under `runs/<runId>.jsonl`:

- `run.started` — `runId`, non-secret config summary, `crewGitSha`, `nodeVersion`
- `run.lock.stale_taken_over` — dead-PID lock replaced (`previousPid`, `previousRunId`)
- `run.stop_file_cleared` — stale `STOP` file removed on startup
- `run.stop_requested` — graceful shutdown triggered via `STOP` file
- `run.resumed` — `jobId`, `issueKey`, `lastCompletedStep`, `stepProgress` (`step N/6`), `skippedSteps`
- `run.heartbeat` — `uptimeMs`, `state` (`working | idle | cooldown`), `jobsByState`, `tirionCalls`
- `scout.completed` / `planner.completed` — discovery counts, skipped & `needsYou` lists
- `job.step` — `jobId`, `issueKey`, `step`, `status` (`started | completed | failed`), `durationMs`
- `job.completed` — `outcome` (`completed | rejected | failed`), `prNumber`, `prUrl`, `gateStatus`, `retried`
- `verifier.push_refused` — push guard rejected a non-`nightshift/*` branch
- `reporter.fallback` / `reporter.webhook_failed` — non-fatal Reporter fallback or webhook error
- `run.interrupted` / `run.halted` / `run.finished` / `error` — terminal run status & errors

---

## Known Limits

1. **Uncommitted `fixed` worktree reliance**: Between `fixed` checkpoint completion and `verified` pushing the branch, edits live locally in `.workspaces/`. If `.workspaces/` is deleted externally before push, `verified` has no remote branch to push.
2. **In-flight `discovered` crash**: If killed before Omega writes its first checkpoint, the job is not in `listIncompleteRuns()` and is simply re-scouted on the next cycle (idempotent).
3. **No Omega inner tool-call journal**: Omega emits `[OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT]` because steps rely on `FileWorkflowRunStore` checkpoints, durable `retryCount=1`, and idempotent handlers rather than an inner tool-call journal.
4. **Gate retry push boundary**: A durable `retryCount=1` is written **before** pushing a retry commit, so a `SIGKILL` after recording prevents a second Tirion retry. If killed mid-`git push` *after* `retryCount=1` is written, resume polls the gate against whatever commit is on the remote branch.
5. **Single-host lock**: `runner.lock.json` coordinates one local host; do not run two instances against the same `TARGET_REPO` from different machines.

---

## Target Repo

- **Target repository**: `mohitjeswani01/edu-pilot-zerops` (my own repository, chosen for real SonarQube issues).

---


## AI Tools Used

- **Tirion** — main build tool and the Fixer's runtime.
- **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`) — agent runtime for workflows, durable checkpointing, subagent supervision, Planner, Reviewer, and Reporter.
- **Google Gemini** (`google:gemini-3.5-flash-lite`) — Omega's Planner, Reviewer, and Reporter model.
- **GitHub Copilot `gpt-4o-mini`** — Tirion's configured worker model.
- **Claude (Anthropic)** — planning and prompt-writing.
