import { readFileSync, writeFileSync } from "node:fs";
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

if (mode === "hang") {
  setInterval(() => {}, 1000);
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
    writeFileSync(
      join(workDir, "src", "target.ts"),
      "export function answer(): number {\n  return 2;\n}\n",
      "utf8"
    );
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

