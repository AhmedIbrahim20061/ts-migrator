import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { verifyProject } from "./verifier";

export interface MigrationResult {
  success: boolean;
  attempts: number;
  targetFile: string;
  lastError?: string;
}

export const AGY_HEADLESS_FLAGS = [
  "--mode",
  "auto",
  "--dangerously-skip-permissions",
  "--disable-slash-commands",
  "--output-format",
  "text",
  "--print-timeout",
  "5m",
] as const;

export function resolveAgyBinary(): string {
  if (process.platform === "win32") {
    const pathEntries = (process.env.PATH ?? "").split(";").filter(Boolean);
    for (const entry of pathEntries) {
      const candidate = path.join(entry.trim(), "agy.exe");
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    const fallbacks = [
      process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")
        : "",
      process.env.USERPROFILE
        ? path.join(process.env.USERPROFILE, "AppData", "Local", "agy", "bin", "agy.exe")
        : "",
    ].filter(Boolean);

    for (const candidate of fallbacks) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    throw new Error("Could not locate agy.exe on PATH or in %LOCALAPPDATA%\\agy\\bin.");
  }

  const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    const candidate = path.join(entry.trim(), "agy");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return "agy";
}

function hasAncestorNodeTypes(startDir: string): boolean {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, "node_modules", "@types", "node"))) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

function getInstalledTsMajorVersion(): number {
  const tsPkgPath = path.resolve(__dirname, "..", "node_modules", "typescript", "package.json");
  try {
    const raw = fs.readFileSync(tsPkgPath, "utf-8");
    const parsed = JSON.parse(raw) as { version?: string };
    const major = Number.parseInt((parsed.version ?? "").split(".")[0], 10);
    return Number.isNaN(major) ? 7 : major;
  } catch {
    return 7;
  }
}

function ensureGradualTsConfig(absTarget: string): void {
  const tsconfigPath = path.join(absTarget, "tsconfig.json");
  if (fs.existsSync(tsconfigPath)) {
    return;
  }

  const tsMajor = getInstalledTsMajorVersion();
  const compilerOptions: Record<string, unknown> = {
    target: "ES2022",
    module: "CommonJS",
    moduleResolution: tsMajor >= 7 ? "bundler" : "Node",
    allowJs: true,
    checkJs: false,
    strict: true,
    noEmit: true,
    esModuleInterop: true,
    skipLibCheck: true,
  };

  if (hasAncestorNodeTypes(absTarget)) {
    compilerOptions.types = ["node"];
  }

  const config = {
    compilerOptions,
    include: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx"],
    exclude: ["node_modules", "dist"],
  };

  fs.writeFileSync(tsconfigPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
}

function buildInitialPrompt(relSource: string, relTarget: string): string {
  return [
    `Convert ONLY the file "${relSource}" to TypeScript at "${relTarget}" inside the current working directory.`,
    "Requirements:",
    `1. Create "${relTarget}" with strict TypeScript types on all parameters, return types, and exports.`,
    `2. Delete the original "${relSource}" file after creating "${relTarget}".`,
    "3. Do NOT use `any`, `@ts-ignore`, or `@ts-expect-error`.",
    "4. Preserve exact runtime exports and behavior using standard named exports (`export function ...` / `export const ...`) so untouched CommonJS `.js` callers using `require(...)` continue working identically under `tsx`.",
    "5. Do NOT modify any other files (do not touch `test.js`, `tsconfig.json`, or any other `.js` files).",
    "6. Do not run extra setup commands; simply write the converted file and delete the original.",
  ].join("\n");
}

function buildRetryPrompt(relSource: string, relTarget: string, errorDetails: string): string {
  return [
    `The previous migration attempt for "${relSource}" -> "${relTarget}" failed verification.`,
    "Exact error output:",
    "```",
    errorDetails,
    "```",
    "Requirements:",
    `1. Fix ONLY "${relTarget}" (and delete "${relSource}" if it still exists).`,
    "2. Keep strict TypeScript types with NO `any`, `@ts-ignore`, or `@ts-expect-error`.",
    "3. Preserve exact runtime exports and behavior for CommonJS callers.",
    "4. Do NOT modify `test.js`, `tsconfig.json`, or any other files.",
  ].join("\n");
}

export function migrateFile(
  targetPath: string,
  relativeFile: string,
  maxRetries = 3,
): MigrationResult {
  const absTarget = path.resolve(targetPath);
  const relSource = relativeFile.replace(/\\/g, "/").replace(/^\.\//, "");

  if (!/\.jsx?$/i.test(relSource)) {
    throw new Error(`Expected a .js or .jsx file path, got: ${relativeFile}`);
  }

  const relTarget = relSource.replace(/\.jsx$/i, ".tsx").replace(/\.js$/i, ".ts");
  const absSource = path.join(absTarget, relSource);
  const absTargetFile = path.join(absTarget, relTarget);

  if (!fs.existsSync(absSource)) {
    throw new Error(`Source file not found: ${absSource}`);
  }

  ensureGradualTsConfig(absTarget);

  const agyBin = resolveAgyBinary();
  console.log(`[Migrator] Target project: ${absTarget}`);
  console.log(`[Migrator] Migrating: ${relSource} -> ${relTarget}`);
  console.log(`[Migrator] Using agy binary: ${agyBin}`);
  console.log(`[Migrator] Flags: ${AGY_HEADLESS_FLAGS.join(" ")} -p <prompt>`);

  const totalAttempts = maxRetries + 1;
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    const prompt =
      attempt === 1
        ? buildInitialPrompt(relSource, relTarget)
        : buildRetryPrompt(relSource, relTarget, lastError ?? "Unknown verification failure.");

    console.log(`\n[Attempt ${attempt}/${totalAttempts}] Running agy...`);
    const agyRun = spawnSync(agyBin, [...AGY_HEADLESS_FLAGS, "-p", prompt], {
      cwd: absTarget,
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    });

    if (agyRun.error || agyRun.status !== 0) {
      const agyOutput = [agyRun.stdout, agyRun.stderr].filter(Boolean).join("\n").trim();
      lastError = `[agy] ${agyOutput || agyRun.error?.message || `Exited with code ${agyRun.status}`}`;
      console.error(`[Attempt ${attempt}/${totalAttempts}] agy execution FAILED:\n${lastError}`);
      continue;
    }

    const agyText = (agyRun.stdout ?? "").trim();
    if (agyText) {
      console.log(`[Attempt ${attempt}/${totalAttempts}] agy output:\n${agyText}`);
    }

    if (!fs.existsSync(absTargetFile)) {
      lastError = `[file] Expected converted file "${relTarget}" was not created.`;
      console.error(`[Attempt ${attempt}/${totalAttempts}] ${lastError}`);
      continue;
    }

    if (fs.existsSync(absSource)) {
      lastError = `[file] Original file "${relSource}" still exists and must be removed.`;
      console.error(`[Attempt ${attempt}/${totalAttempts}] ${lastError}`);
      continue;
    }

    console.log(`[Attempt ${attempt}/${totalAttempts}] Running verification (tsc + tests)...`);
    const verification = verifyProject(absTarget);

    if (verification.passed) {
      console.log(`[Attempt ${attempt}/${totalAttempts}] Verification PASSED (tsc + tests).`);
      if (verification.output) {
        console.log(verification.output);
      }
      return {
        success: true,
        attempts: attempt,
        targetFile: relTarget,
      };
    }

    lastError = `[${verification.stage}] ${verification.output}`;
    console.error(
      `[Attempt ${attempt}/${totalAttempts}] Verification FAILED at stage "${verification.stage}":\n${verification.output}`,
    );
  }

  return {
    success: false,
    attempts: totalAttempts,
    targetFile: relTarget,
    lastError,
  };
}
