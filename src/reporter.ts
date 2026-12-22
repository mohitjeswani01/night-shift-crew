import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createProviderFromModel,
  jsonObjectOutput,
  type ModelProvider
} from "@future-agi/omega-core";
import { agent, createOmega } from "@future-agi/omega-sdk";
import { loadConfig } from "./config.js";
import type { HttpFetch } from "./http.js";
import { writeFileAtomic } from "./job-store.js";
import type { JsonlStepLogger } from "./logger.js";
import { formatDuration, loadRunFacts, type JobFact, type RunFacts } from "./run-facts.js";

const DISCORD_MAX_CHARS = 1900;

export interface ReporterNarrative {
  readonly headline: string;
  readonly oneLiner: string;
  readonly crashStory: string;
}

export interface NarrativeValidationResult {
  readonly valid: boolean;
  readonly reason?: string;
}

export interface GeneratedReportResult {
  readonly runId: string;
  readonly markdownPath: string;
  readonly htmlPath: string;
  readonly usedFallback: boolean;
  readonly fallbackReason?: string;
  readonly webhookSent: boolean;
  readonly narrative: ReporterNarrative;
}

export interface GenerateMorningReportOptions {
  readonly facts: RunFacts;
  readonly reportsDir: string;
  readonly provider?: ModelProvider;
  readonly modelId?: string;
  readonly logger?: JsonlStepLogger;
  readonly discordWebhookUrl?: string;
  readonly fetchFn?: HttpFetch;
}

/**
 * Escape untrusted text before inserting into generated HTML.
 */
export function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeHref(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  return /^https?:\/\//i.test(url) ? url : undefined;
}

/**
 * Build an honest, dry, fact-derived deterministic narrative with zero LLM calls.
 */
export function buildDeterministicNarrative(facts: RunFacts): ReporterNarrative {
  const { prsOpened, gatesPassed, gatesFailed, resumes, staleLockTakeovers, failed, rejected } =
    facts.counts;
  const crashes = resumes + staleLockTakeovers;
  const headlineParts = [
    `Opened ${String(prsOpened)} PR${prsOpened === 1 ? "" : "s"}`,
    `${String(gatesPassed)} gate${gatesPassed === 1 ? "" : "s"} passed`,
    `${String(gatesFailed)} failed`,
    `survived ${String(crashes)} crash/resume event${crashes === 1 ? "" : "s"}`
  ];
  const headline = `${headlineParts.join(", ")}.`;

  let oneLiner: string;
  if (prsOpened === 0 && failed === 0 && rejected === 0) {
    oneLiner = "Quiet shift — no safe PRs opened, and nothing was faked to fill the morning email.";
  } else if (gatesPassed === prsOpened && failed === 0 && prsOpened > 0) {
    oneLiner = "Clean shift — every opened PR passed its SonarQube gate on human-review standby.";
  } else if (crashes > 0) {
    oneLiner = "The process took a hit and picked up right at its last Omega checkpoint.";
  } else {
    oneLiner = "No merges performed — every decision stays with a human reviewer.";
  }

  let crashStory: string;
  if (facts.crashTimeline.length === 0) {
    crashStory = "No crashes, interruptions, stale lock takeovers, or halts occurred during this run.";
  } else {
    crashStory = facts.crashTimeline
      .map((ev) => `${ev.timestamp}: ${ev.label}`)
      .join(" | ");
  }

  return { headline, oneLiner, crashStory };
}

function collectAllowedNumbers(facts: RunFacts): Set<string> {
  const allowed = new Set<string>(["0", "1", "6"]);
  const serialized = JSON.stringify(facts);
  const matches = serialized.match(/\d+(?:\.\d+)?/g) ?? [];
  for (const m of matches) {
    allowed.add(m);
  }
  const spanHours = (facts.totalSpanMs / 3_600_000).toFixed(2);
  const spanHoursShort = String(Math.round(facts.totalSpanMs / 3_600_000));
  allowed.add(spanHours);
  allowed.add(spanHoursShort);
  return allowed;
}

function collectAllowedUrls(facts: RunFacts): Set<string> {
  const urls = new Set<string>();
  for (const job of facts.jobs) {
    if (job.prUrl) {
      urls.add(job.prUrl);
    }
  }
  for (const item of facts.needsYou) {
    if (item.prUrl) {
      urls.add(item.prUrl);
    }
  }
  return urls;
}

const URL_STOP_CHARS = new Set([" ", "\t", "\r", "\n", ")", ">", '"', "'"]);
const URL_TRAILING_PUNCT = new Set([".", ",", ";", ":", "!", "?"]);

function trimTrailingUrlPunctuation(url: string): string {
  let end = url.length;
  while (end > 0 && URL_TRAILING_PUNCT.has(url[end - 1] ?? "")) {
    end -= 1;
  }
  return url.slice(0, end);
}

function extractUrlsAndStrip(text: string): {
  urls: string[];
  strippedText: string;
} {
  const lower = text.toLowerCase();
  const urls: string[] = [];
  const chunks: string[] = [];
  let cursor = 0;
  let pos = 0;

  while ((pos = lower.indexOf("http", pos)) !== -1) {
    if (lower.startsWith("http://", pos) || lower.startsWith("https://", pos)) {
      const schemeLen = lower.startsWith("https://", pos) ? 8 : 7;
      let end = pos + schemeLen;
      while (end < text.length && !URL_STOP_CHARS.has(text[end] ?? "")) {
        end += 1;
      }
      if (end > pos + schemeLen) {
        chunks.push(text.slice(cursor, pos));
        urls.push(trimTrailingUrlPunctuation(text.slice(pos, end)));
        cursor = end;
        pos = end;
        continue;
      }
    }
    pos += 4;
  }
  chunks.push(text.slice(cursor));
  return { urls, strippedText: chunks.join("") };
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.codePointAt(0) ?? -1;
  return code >= 48 && code <= 57;
}

function extractNumbers(text: string): string[] {
  const nums: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isAsciiDigit(text[i] ?? "")) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < text.length && isAsciiDigit(text[i] ?? "")) {
      i += 1;
    }
    if (
      i + 1 < text.length &&
      text[i] === "." &&
      isAsciiDigit(text[i + 1] ?? "")
    ) {
      i += 1;
      while (i < text.length && isAsciiDigit(text[i] ?? "")) {
        i += 1;
      }
    }
    nums.push(text.slice(start, i));
  }
  return nums;
}

/**
 * Validate that every number and URL appearing in an LLM narrative exists in RunFacts.
 */
export function validateNarrativeAgainstFacts(
  narrative: ReporterNarrative,
  facts: RunFacts
): NarrativeValidationResult {
  const combined = `${narrative.headline}\n${narrative.oneLiner}\n${narrative.crashStory}`;
  const allowedUrls = collectAllowedUrls(facts);
  const { urls, strippedText } = extractUrlsAndStrip(combined);
  for (const url of urls) {
    if (!allowedUrls.has(url)) {
      return { valid: false, reason: `ungrounded_url: ${url}` };
    }
  }

  const allowedNumbers = collectAllowedNumbers(facts);
  for (const n of extractNumbers(strippedText)) {
    if (!allowedNumbers.has(n)) {
      return { valid: false, reason: `ungrounded_number: ${n}` };
    }
  }

  return { valid: true };
}

async function generateOmegaNarrative(
  facts: RunFacts,
  provider: ModelProvider,
  modelId: string | undefined
): Promise<ReporterNarrative> {
  const spec = agent({
    id: "tech-debt-reporter",
    name: "Tech Debt Reporter",
    description: "Writes concise, honest morning summaries strictly from RunFacts.",
    instructions: [
      "Write a concise, slightly dry, factual morning report narrative strictly from the JSON RunFacts provided.",
      "Rules:",
      "- Every number and every URL MUST appear verbatim in RunFacts.",
      "- Never invent issues, PR links, times, costs, or causes.",
      "- Keep headline to one sentence, oneLiner to one short sentence, crashStory to 1-3 plain sentences."
    ].join("\n"),
    model: modelId ?? provider.id,
    tools: [],
    output: jsonObjectOutput<ReporterNarrative>(
      {
        headline: "string",
        oneLiner: "string",
        crashStory: "string"
      },
      {
        description: "Validated morning report narrative grounded strictly in RunFacts."
      }
    )
  });

  const app = createOmega({
    providers: [provider],
    agents: [spec],
    defaultAgent: "tech-debt-reporter"
  });
  const { value } = await app.runJson<ReporterNarrative>(
    "tech-debt-reporter",
    `RunFacts JSON:\n${JSON.stringify(facts)}`
  );
  return value;
}

function gateBadgeColor(status: string): string {
  if (status === "OK") {
    return "#16a34a";
  }
  if (status === "ERROR" || status === "WARN" || status === "TIMEOUT") {
    return "#dc2626";
  }
  return "#6b7280";
}

function formatJobTitle(job: JobFact): string {
  return job.prNumber !== undefined
    ? `${job.issueKey} (PR #${String(job.prNumber)})`
    : job.issueKey;
}

/**
 * Render the Markdown morning report.
 */
export function renderMarkdownReport(
  facts: RunFacts,
  narrative: ReporterNarrative
): string {
  const lines: string[] = [
    `# Tech Debt Night Crew — ${facts.runId}`,
    "",
    `> ${narrative.headline}`,
    `> _${narrative.oneLiner}_`,
    "",
    "## At a glance",
    "",
    "| PRs Opened | Gates Passed | Gates Failed | Skipped | Rejected by Review | Retries | Tirion Calls | Span | Resumes |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    `| ${String(facts.counts.prsOpened)} | ${String(facts.counts.gatesPassed)} | ${String(facts.counts.gatesFailed)} | ${String(facts.counts.skipped)} | ${String(facts.counts.rejectedByReview)} | ${String(facts.counts.retries)} | ${String(facts.counts.tirionCalls)} | ${formatDuration(facts.totalSpanMs)} | ${String(facts.counts.resumes)} |`,
    "",
    "## Needs you",
    ""
  ];

  if (facts.needsYou.length === 0) {
    lines.push("Nothing awaiting action.");
  } else {
    for (const item of facts.needsYou) {
      const link = item.prUrl ? ` ([PR](${item.prUrl}))` : "";
      lines.push(`- **[${item.category}] ${item.issueKey}**: ${item.reason}${link}`);
    }
  }

  lines.push("", "## Night timeline", "");
  if (facts.nightTimeline.length === 0) {
    lines.push("No timeline events logged.");
  } else {
    for (const ev of facts.nightTimeline) {
      lines.push(`- \`${ev.timestamp}\` — ${ev.label}`);
    }
  }

  lines.push("", "## Fixes", "");
  if (facts.jobs.length === 0) {
    lines.push("No remediation jobs ran.");
  } else {
    for (const job of facts.jobs) {
      const prText = job.prUrl ? `[PR #${String(job.prNumber ?? "?")}](${job.prUrl})` : "no PR";
      const fileText = job.filePath ?? "unknown file";
      const ruleText = job.rule ?? "unknown rule";
      const reviewNote =
        job.outcome === "rejected_by_review" && job.reviewReasons?.length
          ? ` | rejected_by_review: ${job.reviewReasons.join("; ")}`
          : "";
      lines.push(
        `- **${formatJobTitle(job)}** — \`${ruleText}\` in \`${fileText}\` | ${prText} | gate: **${job.gateStatus}** | ${formatDuration(job.durationMs)}${job.retried ? " | retried" : ""}${reviewNote}`
      );
    }
  }

  lines.push("", "## Skipped", "");
  if (facts.skippedIssues.length === 0) {
    lines.push(
      facts.counts.skipped > 0
        ? `${String(facts.counts.skipped)} issue(s) skipped by guardrails/planner (per-issue reasons not recorded in log).`
        : "No issues skipped."
    );
  } else {
    for (const skipped of facts.skippedIssues) {
      lines.push(`- **${skipped.issueKey}**: ${skipped.reason}`);
    }
  }

  lines.push("", "## Crash and resume story", "", narrative.crashStory, "", "## What went wrong", "");
  if (facts.whatWentWrong.length === 0) {
    lines.push("nothing failed");
  } else {
    for (const entry of facts.whatWentWrong) {
      lines.push(`- ${entry}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Render a single self-contained, mobile-friendly light/dark HTML report with zero external assets.
 */
export function renderHtmlReport(
  facts: RunFacts,
  narrative: ReporterNarrative
): string {
  const needsHtml =
    facts.needsYou.length === 0
      ? "<p class=\"muted\">Nothing awaiting action.</p>"
      : `<ul class="list">${facts.needsYou
          .map((item) => {
            const href = safeHref(item.prUrl);
            const link = href
              ? ` <a href="${escapeHtml(href)}">Open PR</a>`
              : "";
            return `<li><span class="tag">${escapeHtml(item.category)}</span> <strong>${escapeHtml(item.issueKey)}</strong> — ${escapeHtml(item.reason)}${link}</li>`;
          })
          .join("")}</ul>`;

  const timelineHtml =
    facts.nightTimeline.length === 0
      ? "<p class=\"muted\">No timeline events logged.</p>"
      : `<ol class="timeline">${facts.nightTimeline
          .map(
            (ev) =>
              `<li><time>${escapeHtml(ev.timestamp)}</time><span>${escapeHtml(ev.label)}</span></li>`
          )
          .join("")}</ol>`;

  const cardsHtml =
    facts.jobs.length === 0
      ? "<p class=\"muted\">No remediation jobs ran.</p>"
      : `<div class="cards">${facts.jobs
          .map((job) => {
            const href = safeHref(job.prUrl);
            const prHtml = href
              ? `<a href="${escapeHtml(href)}">PR #${escapeHtml(String(job.prNumber ?? "?"))}</a>`
              : `<span class="muted">No PR</span>`;
            const badgeBg = gateBadgeColor(job.gateStatus);
            const reviewHtml =
              job.outcome === "rejected_by_review" && job.reviewReasons?.length
                ? `<p class="meta">Rejected by review: ${escapeHtml(job.reviewReasons.join("; "))}</p>`
                : "";
            return `<article class="card"><div class="card-top"><strong>${escapeHtml(formatJobTitle(job))}</strong><span class="badge" style="background:${badgeBg}">Gate: ${escapeHtml(job.gateStatus)}</span></div><p class="meta"><code>${escapeHtml(job.rule ?? "unknown rule")}</code> · <code>${escapeHtml(job.filePath ?? "unknown file")}</code></p><p class="meta">${prHtml} · ${escapeHtml(formatDuration(job.durationMs))}${job.retried ? " · retried" : ""}</p>${reviewHtml}</article>`;
          })
          .join("")}</div>`;

  const wrongHtml =
    facts.whatWentWrong.length === 0
      ? "<p class=\"ok\">nothing failed</p>"
      : `<ul class="list">${facts.whatWentWrong
          .map((item) => `<li>${escapeHtml(item)}</li>`)
          .join("")}</ul>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tech Debt Night Crew — ${escapeHtml(facts.runId)}</title>
<style>
:root{color-scheme:light dark;--bg:#f8fafc;--card:#ffffff;--text:#0f172a;--muted:#475569;--border:#e2e8f0;--accent:#4f46e5}
@media(prefers-color-scheme:dark){:root{--bg:#0b1120;--card:#111827;--text:#f1f5f9;--muted:#94a3b8;--border:#1e293b;--accent:#818cf8}}
body{margin:0;padding:16px;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:860px;margin:0 auto}
h1{font-size:1.5rem;margin:0 0 6px}
h2{font-size:1.1rem;margin:24px 0 10px}
.sub{color:var(--muted);margin:0 0 16px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px}
.stat{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:10px}
.stat strong{display:block;font-size:1.25rem}
.stat span{font-size:.8rem;color:var(--muted)}
.cards{display:grid;grid-template-columns:1fr;gap:10px}
.card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:12px}
.card-top{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.badge{color:#fff;font-size:.75rem;padding:2px 8px;border-radius:999px;font-weight:600}
.tag{display:inline-block;border:1px solid var(--border);border-radius:6px;padding:1px 6px;font-size:.75rem;text-transform:uppercase}
.timeline{list-style:none;padding:0;margin:0;display:grid;gap:6px}
.timeline li{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:8px 10px;display:flex;gap:10px;flex-wrap:wrap}
time{color:var(--muted);font-family:ui-monospace,monospace;font-size:.8rem}
.list{padding-left:18px;margin:0}
.meta{margin:6px 0 0;color:var(--muted);font-size:.88rem}
.muted{color:var(--muted)}
.ok{color:#16a34a;font-weight:600}
a{color:var(--accent)}
code{font-family:ui-monospace,monospace;font-size:.85em;word-break:break-word}
</style>
</head>
<body>
<main>
<h1>Tech Debt Night Crew — ${escapeHtml(facts.runId)}</h1>
<p><strong>${escapeHtml(narrative.headline)}</strong></p>
<p class="sub">${escapeHtml(narrative.oneLiner)}</p>
<section class="grid">
<div class="stat"><strong>${String(facts.counts.prsOpened)}</strong><span>PRs opened</span></div>
<div class="stat"><strong>${String(facts.counts.gatesPassed)}</strong><span>Gates passed</span></div>
<div class="stat"><strong>${String(facts.counts.gatesFailed)}</strong><span>Gates failed</span></div>
<div class="stat"><strong>${String(facts.counts.skipped)}</strong><span>Skipped</span></div>
<div class="stat"><strong>${String(facts.counts.rejectedByReview)}</strong><span>Rejected by review</span></div>
<div class="stat"><strong>${String(facts.counts.retries)}</strong><span>Retries</span></div>
<div class="stat"><strong>${String(facts.counts.tirionCalls)}</strong><span>Tirion calls</span></div>
<div class="stat"><strong>${escapeHtml(formatDuration(facts.totalSpanMs))}</strong><span>Span</span></div>
<div class="stat"><strong>${String(facts.counts.resumes)}</strong><span>Resumes</span></div>
</section>
<h2>Needs you</h2>${needsHtml}
<h2>Night timeline</h2>${timelineHtml}
<h2>Fixes</h2>${cardsHtml}
<h2>Crash &amp; resume story</h2><p>${escapeHtml(narrative.crashStory)}</p>
<h2>What went wrong</h2>${wrongHtml}
</main>
</body>
</html>
`;
}

/**
 * Format a compact Discord webhook message strictly within Discord's character limit.
 */
export function buildDiscordWebhookMessage(
  facts: RunFacts,
  narrative: ReporterNarrative
): string {
  const lines = [
    `**Tech Debt Night Crew — ${facts.runId}**`,
    narrative.headline,
    narrative.oneLiner,
    `Span: ${formatDuration(facts.totalSpanMs)} | Tirion calls: ${String(facts.counts.tirionCalls)} | Rejected by review: ${String(facts.counts.rejectedByReview)} | Resumes: ${String(facts.counts.resumes)}`
  ];
  const links = facts.jobs
    .filter((j) => j.prUrl)
    .slice(0, 8)
    .map((j) => `• ${j.issueKey} (${j.gateStatus}): ${j.prUrl ?? ""}`);
  if (links.length > 0) {
    lines.push("PRs:", ...links);
  }
  const combined = lines.join("\n");
  return combined.length <= DISCORD_MAX_CHARS
    ? combined
    : `${combined.slice(0, DISCORD_MAX_CHARS - 3)}...`;
}

/**
 * Generate Markdown + self-contained HTML reports (and optional Discord webhook),
 * never throwing on LLM, validation, or webhook failures.
 */
export async function generateMorningReport(
  options: GenerateMorningReportOptions
): Promise<GeneratedReportResult> {
  const { facts } = options;
  mkdirSync(options.reportsDir, { recursive: true });

  let narrative = buildDeterministicNarrative(facts);
  let usedFallback = false;
  let fallbackReason: string | undefined;

  if (options.provider !== undefined) {
    try {
      const candidate = await generateOmegaNarrative(
        facts,
        options.provider,
        options.modelId
      );
      const validation = validateNarrativeAgainstFacts(candidate, facts);
      if (validation.valid) {
        narrative = candidate;
      } else {
        usedFallback = true;
        fallbackReason = validation.reason ?? "validation_failed";
      }
    } catch (error) {
      usedFallback = true;
      fallbackReason = error instanceof Error ? error.message : String(error);
    }

    if (usedFallback) {
      options.logger?.logEvent({
        event: "reporter.fallback",
        runId: facts.runId,
        data: { reason: fallbackReason ?? "unknown" }
      });
    }
  }

  const markdownPath = join(options.reportsDir, `${facts.runId}.md`);
  const htmlPath = join(options.reportsDir, `${facts.runId}.html`);
  writeFileAtomic(markdownPath, renderMarkdownReport(facts, narrative));
  writeFileAtomic(htmlPath, renderHtmlReport(facts, narrative));

  let webhookSent = false;
  if (options.discordWebhookUrl) {
    const fetchFn = options.fetchFn ?? fetch;
    try {
      const res = await fetchFn(options.discordWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: buildDiscordWebhookMessage(facts, narrative)
        })
      });
      if (!res.ok) {
        throw new Error(`HTTP ${String(res.status)}`);
      }
      webhookSent = true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      options.logger?.logEvent({
        event: "reporter.webhook_failed",
        runId: facts.runId,
        data: { reason }
      });
    }
  }

  return {
    runId: facts.runId,
    markdownPath,
    htmlPath,
    usedFallback,
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    webhookSent,
    narrative
  };
}

export function parseReportArgs(argv: readonly string[]): { runId?: string } {
  let runId: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      continue;
    }
    if (token === "--run") {
      const next = argv[i + 1];
      if (!next || next.trim().length === 0) {
        throw new Error("--run requires a runId");
      }
      runId = next.trim();
      i += 1;
    } else {
      throw new Error(`Unknown report option: ${token ?? ""}`);
    }
  }
  return runId !== undefined ? { runId } : {};
}

export function resolveReportModelSpec(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.OMEGA_MODEL?.trim();
  if (explicit) {
    return explicit;
  }
  if (env.GEMINI_API_KEY || env.GOOGLE_API_KEY) {
    return "google:gemini-2.5-flash";
  }
  if (env.ANTHROPIC_API_KEY) {
    return "anthropic:claude-sonnet-4-5";
  }
  if (env.OPENAI_API_KEY) {
    return "openai:gpt-4o-mini";
  }
  return undefined;
}

export async function runReportCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<GeneratedReportResult> {
  const args = parseReportArgs(argv);
  const config = loadConfig(env);
  const facts = loadRunFacts({
    runsDir: config.runsDir,
    stateDir: config.stateDir,
    ...(args.runId !== undefined ? { runId: args.runId } : {}),
    heartbeatIntervalSec: config.heartbeatIntervalSec
  });

  let provider: ModelProvider | undefined;
  const modelSpec = resolveReportModelSpec(env);
  if (modelSpec) {
    try {
      provider = createProviderFromModel(modelSpec);
    } catch {
      provider = undefined;
    }
  }

  return generateMorningReport({
    facts,
    reportsDir: join(config.runsDir, "reports"),
    ...(provider !== undefined
      ? { provider, ...(modelSpec !== undefined ? { modelId: modelSpec } : {}) }
      : {}),
    ...(config.discordWebhookUrl !== undefined
      ? { discordWebhookUrl: config.discordWebhookUrl }
      : {})
  });
}

const currentFile = fileURLToPath(import.meta.url);
if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === currentFile
) {
  runReportCli()
    .then((result) => {
      process.stdout.write(
        `Report generated:\n- ${result.markdownPath}\n- ${result.htmlPath}\n`
      );
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`
      );
      process.exitCode = 1;
    });
}
