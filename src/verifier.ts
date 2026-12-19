import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";

export interface VerificationResult {
  passed: boolean;
  stage?: "tsc" | "test";
  output: string;
}

const TSC_SCRIPT = path.resolve(__dirname, "..", "node_modules", "typescript", "bin", "tsc");
const TSX_SCRIPT = path.resolve(__dirname, "..", "node_modules", "tsx", "dist", "cli.mjs");

export function verifyProject(targetPath: string): VerificationResult {
  const absTarget = path.resolve(targetPath);
  const tsconfigPath = path.join(absTarget, "tsconfig.json");

  if (!fs.existsSync(tsconfigPath)) {
    return {
      passed: false,
      stage: "tsc",
      output: `Missing tsconfig.json in target directory: ${absTarget}`,
    };
  }

  const tscRun = spawnSync(process.execPath, [TSC_SCRIPT, "--noEmit", "-p", tsconfigPath], {
    cwd: absTarget,
    encoding: "utf-8",
  });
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
    const testRun = spawnSync(process.execPath, [TSX_SCRIPT, "--test", "test.js"], {
      cwd: absTarget,
      encoding: "utf-8",
    });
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
