import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { verifyProject } from "./verifier";

export interface MigrationResult {
  success: boolean;
  attempts: number;
  targetFile: string;
  lastError?: string;
}

interface SpawnOutput {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

interface GuardrailCheckResult {
  ok: boolean;
  violations: string[];
  details?: string;
}

export const AGY_HEADLESS_FLAGS = [
  "--sandbox",
  "--mode",
  "auto",
  "--dangerously-skip-permissions",
  "--disable-slash-commands",
  "--output-format",
  "text",
  "--print-timeout",
  "5m",
] as const;

function spawnAsync(command: string, args: readonly string[], cwd: string): Promise<SpawnOutput> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    child.on("error", (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ status: null, stdout, stderr, error });
    });

    child.on("close", (status: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ status, stdout, stderr });
    });
  });
}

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

export function ensureGradualTsConfig(absTarget: string): boolean {
  const tsconfigPath = path.join(absTarget, "tsconfig.json");
  if (fs.existsSync(tsconfigPath)) {
    return false;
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
  return true;
}

function normalizeGitPath(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith("\"") && cleaned.endsWith("\"") && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1).replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
  }
  return cleaned.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isAllowedStatusEntry(
  statusCode: string,
  rawPathPart: string,
  relSource: string,
  relTarget: string,
  allowTsConfig: boolean,
): boolean {
  const code = statusCode.trim();

  if (statusCode.includes("R") && rawPathPart.includes(" -> ")) {
    const [fromRaw, toRaw] = rawPathPart.split(" -> ");
    const fromPath = normalizeGitPath(fromRaw);
    const toPath = normalizeGitPath(toRaw);
    return fromPath === relSource && toPath === relTarget;
  }

  const filePath = normalizeGitPath(rawPathPart);

  if (allowTsConfig && filePath === "tsconfig.json") {
    return true;
  }

  if (filePath === relSource) {
    return code === "D";
  }

  if (filePath === relTarget) {
    return code === "??" || code === "A" || code === "AM";
  }

  return false;
}

async function checkDiffGuardrail(
  absTarget: string,
  relSource: string,
  relTarget: string,
  allowTsConfig: boolean,
): Promise<GuardrailCheckResult> {
  const statusRun = await spawnAsync("git", ["status", "--porcelain", "-uall"], absTarget);
  if (statusRun.error || statusRun.status !== 0) {
    const detail = [statusRun.stdout, statusRun.stderr].filter(Boolean).join("\n").trim();
    return {
      ok: false,
      violations: ["<git status failed>"],
      details: detail || statusRun.error?.message || "Failed to execute git status.",
    };
  }

  const lines = statusRun.stdout
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length >= 4);

  const violations: string[] = [];

  for (const line of lines) {
    const statusCode = line.slice(0, 2);
    const rawPathPart = line.slice(3);
    if (!isAllowedStatusEntry(statusCode, rawPathPart, relSource, relTarget, allowTsConfig)) {
      violations.push(line);
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      violations,
      details: violations.join("\n"),
    };
  }

  return { ok: true, violations: [] };
}

async function revertUnauthorizedChanges(absTarget: string, recreateTsConfig: boolean): Promise<void> {
  await spawnAsync("git", ["reset", "--hard", "HEAD"], absTarget);
  await spawnAsync("git", ["checkout", "--", "."], absTarget);
  await spawnAsync("git", ["clean", "-fd"], absTarget);
  if (recreateTsConfig) {
    ensureGradualTsConfig(absTarget);
  }
}

function buildInitialPrompt(relSource: string, relTarget: string): string {
  return [
    `Convert ONLY the file "${relSource}" to TypeScript at "${relTarget}" inside the current working directory.`,
    "Requirements:",
    `1. Create "${relTarget}" with strict TypeScript types on all parameters, return types, and exports.`,
    `2. Delete the original "${relSource}" file after creating "${relTarget}".`,
    "3. Do NOT use `any`, `@ts-ignore`, or `@ts-expect-error`.",
    "4. Preserve exact runtime exports and behavior so untouched CommonJS `.js` callers using `require(...)` continue working identically under `tsx`. When a CommonJS file uses default assignment (`module.exports = fn` or `exports = module.exports = fn`), preserve exact CommonJS `require()` compatibility (e.g., use `export = fn`, attaching any properties directly onto `fn` before `export = fn`) so callers receive `fn` directly instead of `{ default: fn }`. When it exports an object of named properties (`module.exports = { a, b }`), use standard named exports (`export function ...` / `export const ...`).",
    "5. Do NOT modify, create, or delete any other files (do not touch `test.js`, `tsconfig.json`, or any other `.js` files). Any unauthorized change will be automatically reverted.",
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
    `1. Fix ONLY "${relTarget}" (and ensure "${relSource}" is deleted; if the guardrail reverted the working tree, recreate "${relTarget}" from "${relSource}" and delete "${relSource}").`,
    "2. Keep strict TypeScript types with NO `any`, `@ts-ignore`, or `@ts-expect-error`.",
    "3. Preserve exact runtime exports and behavior for CommonJS callers. When a file originally used `module.exports = fn` (or `exports = module.exports = fn`), use `export = fn` (attaching any properties directly onto `fn`) so `require(...)` returns `fn` directly instead of `{ default: fn }`. When it exported `{ a, b }`, use named exports.",
    "4. Do NOT modify, create, or delete `test.js`, `tsconfig.json`, or any other files — any unauthorized file changes will be automatically reverted by the guardrail.",
  ].join("\n");
}

export async function migrateFile(
  targetPath: string,
  relativeFile: string,
  maxRetries = 3,
  testCmd?: string,
): Promise<MigrationResult> {
  const absTarget = path.resolve(targetPath);
  const relSource = relativeFile.replace(/\\/g, "/").replace(/^\.\//, "");
  const prefix = `[${relSource}]`;

  if (!/\.jsx?$/i.test(relSource)) {
    throw new Error(`Expected a .js or .jsx file path, got: ${relativeFile}`);
  }

  const relTarget = relSource.replace(/\.jsx$/i, ".tsx").replace(/\.js$/i, ".ts");
  const absSource = path.join(absTarget, relSource);
  const absTargetFile = path.join(absTarget, relTarget);

  if (!fs.existsSync(absSource)) {
    throw new Error(`Source file not found: ${absSource}`);
  }

  const createdTsConfig = ensureGradualTsConfig(absTarget);
  const isGitRepo = fs.existsSync(path.join(absTarget, ".git"));
  const agyBin = resolveAgyBinary();

  console.log(`${prefix} Target project: ${absTarget}`);
  console.log(`${prefix} Migrating: ${relSource} -> ${relTarget}`);
  console.log(`${prefix} Using agy binary: ${agyBin}`);
  console.log(`${prefix} Flags: ${AGY_HEADLESS_FLAGS.join(" ")} -p <prompt>`);
  console.log(`${prefix} Diff guardrail: ${isGitRepo ? "enabled" : "disabled (not a git repo root)"}`);
  console.log(`${prefix} Test command: ${testCmd?.trim() ? testCmd.trim() : "(auto: test.js)"}`);

  const totalAttempts = maxRetries + 1;
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    const prompt =
      attempt === 1
        ? buildInitialPrompt(relSource, relTarget)
        : buildRetryPrompt(relSource, relTarget, lastError ?? "Unknown verification failure.");

    console.log(`\n${prefix} [Attempt ${attempt}/${totalAttempts}] Running agy...`);
    const agyRun = await spawnAsync(agyBin, [...AGY_HEADLESS_FLAGS, "-p", prompt], absTarget);

    if (agyRun.error || agyRun.status !== 0) {
      const agyOutput = [agyRun.stdout, agyRun.stderr].filter(Boolean).join("\n").trim();
      lastError = `[agy] ${agyOutput || agyRun.error?.message || `Exited with code ${agyRun.status}`}`;
      console.error(`${prefix} [Attempt ${attempt}/${totalAttempts}] agy execution FAILED:\n${lastError}`);
      if (isGitRepo) {
        await revertUnauthorizedChanges(absTarget, createdTsConfig);
      }
      continue;
    }

    const agyText = agyRun.stdout.trim();
    if (agyText) {
      console.log(`${prefix} [Attempt ${attempt}/${totalAttempts}] agy output:\n${agyText}`);
    }

    if (isGitRepo) {
      const guardrail = await checkDiffGuardrail(absTarget, relSource, relTarget, createdTsConfig);
      if (!guardrail.ok) {
        await revertUnauthorizedChanges(absTarget, createdTsConfig);
        lastError = `[guardrail] Unauthorized file changes detected and reverted:\n${guardrail.details ?? guardrail.violations.join("\n")}`;
        console.error(`${prefix} [Attempt ${attempt}/${totalAttempts}] ${lastError}`);
        continue;
      }
      console.log(`${prefix} [Attempt ${attempt}/${totalAttempts}] Diff guardrail PASSED.`);
    }

    if (!fs.existsSync(absTargetFile)) {
      lastError = `[file] Expected converted file "${relTarget}" was not created.`;
      console.error(`${prefix} [Attempt ${attempt}/${totalAttempts}] ${lastError}`);
      continue;
    }

    if (fs.existsSync(absSource)) {
      lastError = `[file] Original file "${relSource}" still exists and must be removed.`;
      console.error(`${prefix} [Attempt ${attempt}/${totalAttempts}] ${lastError}`);
      continue;
    }

    console.log(`${prefix} [Attempt ${attempt}/${totalAttempts}] Running verification (tsc + tests)...`);
    const verification = await verifyProject(absTarget, testCmd);

    if (verification.passed) {
      console.log(`${prefix} [Attempt ${attempt}/${totalAttempts}] Verification PASSED (tsc + tests).`);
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
      `${prefix} [Attempt ${attempt}/${totalAttempts}] Verification FAILED at stage "${verification.stage}":\n${verification.output}`,
    );
  }

  return {
    success: false,
    attempts: totalAttempts,
    targetFile: relTarget,
    lastError,
  };
}
