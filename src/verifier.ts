import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

export interface VerificationResult {
  passed: boolean;
  stage?: "tsc" | "test";
  output: string;
}

interface SpawnOutput {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

const TSC_SCRIPT = path.resolve(__dirname, "..", "node_modules", "typescript", "bin", "tsc");
const TSX_SCRIPT = path.resolve(__dirname, "..", "node_modules", "tsx", "dist", "cli.mjs");
const TSX_LOADER = path.resolve(__dirname, "..", "node_modules", "tsx", "dist", "loader.mjs");

function ensureTsxBridgeLoader(): string {
  const bridgePath = path.join(os.tmpdir(), "ts-migrator-tsx-bridge.mjs");
  const loaderUrl = pathToFileURL(TSX_LOADER).href;
  const content = [
    `import ${JSON.stringify(loaderUrl)};`,
    'import fs from "node:fs";',
    'import Module from "node:module";',
    "",
    "const origResolve = Module._resolveFilename;",
    "Module._resolveFilename = function (request, parent, isMain, options) {",
    "  try {",
    "    return origResolve.call(this, request, parent, isMain, options);",
    "  } catch (err) {",
    '    if (err && err.code === "MODULE_NOT_FOUND") {',
    '      if (typeof request === "string" && /\\.jsx?$/i.test(request)) {',
    '        const tsReq = request.replace(/\\.jsx$/i, ".tsx").replace(/\\.js$/i, ".ts");',
    "        try {",
    "          return origResolve.call(this, tsReq, parent, isMain, options);",
    "        } catch {",
    "          // Fall through",
    "        }",
    "      }",
    '      if (typeof err.message === "string") {',
    "        const match = err.message.match(/Cannot find module '([^']+\\.jsx?)'/i);",
    "        if (match) {",
    '          const tsCandidate = match[1].replace(/\\.jsx$/i, ".tsx").replace(/\\.js$/i, ".ts");',
    "          if (fs.existsSync(tsCandidate)) {",
    "            return tsCandidate;",
    "          }",
    "        }",
    "      }",
    "    }",
    "    throw err;",
    "  }",
    "};",
    "",
  ].join("\n");

  let needsWrite = true;
  if (fs.existsSync(bridgePath)) {
    try {
      needsWrite = fs.readFileSync(bridgePath, "utf-8") !== content;
    } catch {
      needsWrite = true;
    }
  }
  if (needsWrite) {
    fs.writeFileSync(bridgePath, content, "utf-8");
  }

  return pathToFileURL(bridgePath).href;
}

export function buildTsxNodeOptions(existing?: string): string {
  const bridgeUrl = ensureTsxBridgeLoader();
  const importFlag = `--import ${bridgeUrl}`;
  const trimmed = existing?.trim() ?? "";

  if (!trimmed) {
    return importFlag;
  }
  if (trimmed.includes(bridgeUrl)) {
    return trimmed;
  }
  return `${trimmed} ${importFlag}`;
}

function spawnAsync(
  command: string,
  args: readonly string[],
  cwd: string,
  shell = false,
  env?: NodeJS.ProcessEnv,
): Promise<SpawnOutput> {
  return new Promise((resolve) => {
    const child = shell
      ? spawn(command, {
          cwd,
          shell: true,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(command, [...args], {
          cwd,
          env,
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

export async function verifyProject(
  targetPath: string,
  testCmd?: string,
): Promise<VerificationResult> {
  const absTarget = path.resolve(targetPath);
  const tsconfigPath = path.join(absTarget, "tsconfig.json");

  if (!fs.existsSync(tsconfigPath)) {
    return {
      passed: false,
      stage: "tsc",
      output: `Missing tsconfig.json in target directory: ${absTarget}`,
    };
  }

  const tscRun = await spawnAsync(process.execPath, [TSC_SCRIPT, "--noEmit", "-p", tsconfigPath], absTarget);
  const tscOutput = [tscRun.stdout, tscRun.stderr].filter(Boolean).join("\n").trim();

  if (tscRun.error || tscRun.status !== 0) {
    return {
      passed: false,
      stage: "tsc",
      output: tscOutput || tscRun.error?.message || "TypeScript check failed.",
    };
  }

  const trimmedTestCmd = testCmd?.trim();
  if (trimmedTestCmd) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_OPTIONS: buildTsxNodeOptions(process.env.NODE_OPTIONS),
    };
    const testRun = await spawnAsync(trimmedTestCmd, [], absTarget, true, env);
    const testOutput = [testRun.stdout, testRun.stderr].filter(Boolean).join("\n").trim();

    if (testRun.error || testRun.status !== 0) {
      return {
        passed: false,
        stage: "test",
        output: testOutput || testRun.error?.message || "Custom test command failed.",
      };
    }

    return {
      passed: true,
      output: testOutput || "Type-checking and custom tests passed.",
    };
  }

  const testFile = path.join(absTarget, "test.js");
  if (fs.existsSync(testFile)) {
    const testRun = await spawnAsync(process.execPath, [TSX_SCRIPT, "--test", "test.js"], absTarget);
    const testOutput = [testRun.stdout, testRun.stderr].filter(Boolean).join("\n").trim();

    if (testRun.error || testRun.status !== 0) {
      return {
        passed: false,
        stage: "test",
        output: testOutput || testRun.error?.message || "Tests failed.",
      };
    }

    return {
      passed: true,
      output: testOutput || "Type-checking and tests passed.",
    };
  }

  return {
    passed: true,
    output: tscOutput || "Type-checking passed (no test.js found).",
  };
}
