import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function readArgValue(args, flag, shortFlag) {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === flag || (shortFlag && args[i] === shortFlag)) {
      return args[i + 1];
    }
  }
  return undefined;
}

const args = process.argv.slice(2);
const workDir = readArgValue(args, "--cd", "-C") ?? process.cwd();
const promptArg = readArgValue(args, "--prompt", "-p");
const stdinText =
  promptArg === "-" ? readFileSync(0, "utf8") : (promptArg ?? "");
const mode = process.env.TIRION_STUB_MODE ?? "clean";

const sensitiveKeys = [
  "GITHUB_TOKEN",
  "SONAR_TOKEN",
  "DISCORD_WEBHOOK_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY"
];
const leaked = sensitiveKeys.filter((key) => process.env[key] !== undefined);
if (leaked.length > 0) {
  console.log(
    JSON.stringify({
      schema_version: 1,
      outcome: { status: "failed" },
      exit_code: 1,
      error: `secret_leak_detected:${leaked.join(",")}`
    })
  );
  process.exit(1);
}

if (mode === "hang") {
  setInterval(() => {}, 1000);
} else if (mode === "deprecated_model") {
  console.log(
    JSON.stringify({
      schema_version: 1,
      outcome: { status: "failed" },
      exit_code: 1,
      error:
        'provider request failed: GitHub Copilot 400 Bad Request: The requested model "kimi-k3" has been deprecated and is no longer available. (type=invalid_request_error, code=model_deprecated)'
    })
  );
  process.exit(1);
} else if (mode === "permission_prompt") {
  console.log(
    JSON.stringify({
      schema_version: 1,
      outcome: { status: "failed" },
      exit_code: 1,
      error: "Permission prompt refused in fail-on-ask mode: npm install"
    })
  );
  process.exit(1);
} else if (mode === "fail") {
  console.log(
    JSON.stringify({
      schema_version: 1,
      outcome: { status: "failed" },
      exit_code: 1,
      error: "stub simulated tirion failure"
    })
  );
  process.exit(1);
} else {
  if (mode === "clean") {
    const srcTarget = join(workDir, "src", "target.ts");
    const smokeTarget = join(workDir, "sample.ts");
    const cleanCode = "export function answer(): number {\n  return 2;\n}\n";
    if (existsSync(join(workDir, "src"))) {
      writeFileSync(srcTarget, cleanCode, "utf8");
    } else {
      writeFileSync(smokeTarget, cleanCode, "utf8");
    }
  } else if (mode === "oversized_files") {
    writeFileSync(
      join(workDir, "src", "target.ts"),
      "export function answer(): number {\n  return 2;\n}\n",
      "utf8"
    );
    writeFileSync(join(workDir, "extra1.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(workDir, "extra2.ts"), "export const b = 2;\n", "utf8");
  } else if (mode === "oversized_lines") {
    const extraLines = Array.from(
      { length: 20 },
      (_, idx) => `export const line${String(idx)} = ${String(idx)};`
    ).join("\n");
    writeFileSync(
      join(workDir, "src", "target.ts"),
      `export function answer(): number {\n  return 2;\n}\n${extraLines}\n`,
      "utf8"
    );
  }

  console.log(
    JSON.stringify({
      schema_version: 1,
      outcome: { status: "completed" },
      exit_code: 0,
      final_text: `Stub (${mode}) processed ${String(stdinText.length)} prompt chars`
    })
  );
}
