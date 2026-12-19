import { spawn } from "child_process";
import fs from "fs";
import path from "path";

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

export async function verifyProject(targetPath: string): Promise<VerificationResult> {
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
