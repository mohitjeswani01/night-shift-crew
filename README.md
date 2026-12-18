# night-shift-crew

Tech Debt Night Crew is a crash-safe TypeScript / Node.js (`>=22.18.0`) scaffold where an Omega agent workflow remediates SonarQube issues overnight and hands fixes to Tirion.

## What it does

- Orchestrates each remediation job through six idempotent stages: `discovered` -> `planned` -> `fixed` -> `verified` -> `pr_opened` -> `reported`.
- Uses Omega's `FileWorkflowRunStore` + `createWorkflowCheckpointer` as the single source of truth for step progress so a restarted process resumes from the last saved checkpoint without repeating completed steps.
- Keeps a thin metadata-only `JobStore` (`jobs.json`, written atomically via temp file + `fsync` + `rename`) holding issue keys, branch names, and Omega run/checkpoint pointers.
- Writes timestamped, secret-redacted JSONL step logs to `runs/`.
- Defines typed interfaces for the five crew roles (`scout`, `planner`, `fixer`, `verifier`, `reporter`); Tirion CLI execution is scoped to typed launch requirements only in this scaffold.

## Setup

```bash
cp .env.example .env
npm ci --ignore-scripts
```

## How to run

```bash
npm run build
npm run lint
npm test
npm run test:coverage
npm start
```

## Pull-the-plug test

_Placeholder: kill the runner mid-flight between supersteps and restart to verify end-to-end crash recovery with a live Tirion worktree._

## AI tools used

- **Tirion** — main build and coding worker tool for the scaffold and upcoming overnight fix execution.
