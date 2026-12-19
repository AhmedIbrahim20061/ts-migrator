import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { ensureGradualTsConfig, migrateFile } from "./migrator";
import {
  createPullRequest,
  type FileMigrationResult,
  generateMigrationReport,
  type MigrationSummary,
} from "./reporter";
import { scanProject } from "./scanner";
import { verifyProject } from "./verifier";

export interface MigrateProjectOptions {
  concurrency?: number;
  maxRetries?: number;
  createPr?: boolean;
  testCmd?: string;
}

export type FileMigrationMetric = FileMigrationResult;

export interface ProjectMigrationReport {
  targetPath: string;
  branch: string;
  totalWaves: number;
  totalFiles: number;
  migratedFiles: number;
  failedFiles: number;
  passRate: number;
  totalAttempts: number;
  totalDurationMs: number;
  circularDependencies: string[];
  fileMetrics: FileMigrationMetric[];
  reportPath?: string;
  prUrl?: string;
}

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

interface WaveWorker {
  wave: number;
  file: string;
  safeName: string;
  workerBranch: string;
  worktreePath: string;
}

interface WorkerOutcome {
  worker: WaveWorker;
  metric: FileMigrationMetric;
}

const MIGRATION_BRANCH = "ts-migration";

function gitExec(cwd: string, args: readonly string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", [...args], {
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

function formatGitError(res: GitResult, context: string): string {
  const detail = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
  return `${context}: ${detail || res.error?.message || `exit code ${res.status}`}`;
}

async function getAuthorPrefix(cwd: string): Promise<string[]> {
  const nameRes = await gitExec(cwd, ["config", "user.name"]);
  const emailRes = await gitExec(cwd, ["config", "user.email"]);
  const hasName = nameRes.status === 0 && nameRes.stdout.trim().length > 0;
  const hasEmail = emailRes.status === 0 && emailRes.stdout.trim().length > 0;

  if (hasName && hasEmail) {
    return [];
  }

  return ["-c", "user.name=ts-migrator", "-c", "user.email=ts-migrator@local"];
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }

  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      results[current] = await worker(items[current]);
    }
  });

  await Promise.all(runners);
  return results;
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  return `${(ms / 1000).toFixed(2)}s`;
}

function printFinalReport(report: ProjectMigrationReport): void {
  console.log("");
  console.log("========================================");
  console.log("         Final Migration Report         ");
  console.log("========================================");
  console.log(`Target:   ${report.targetPath}`);
  console.log(`Branch:   ${report.branch}`);
  console.log("");
  console.log("Per-File Results:");
  for (const m of report.fileMetrics) {
    const status = m.success ? "PASS" : "FAIL";
    console.log(
      `  [Wave ${m.wave}] ${status}  ${m.sourceFile} -> ${m.targetFile}  (attempts: ${m.attempts}, time: ${formatDuration(m.durationMs)})`,
    );
    if (m.lastError) {
      console.log(`           Error: ${m.lastError.split(/\r?\n/)[0]}`);
    }
  }
  console.log("");
  console.log("Summary:");
  console.log(`  Total Waves:    ${report.totalWaves}`);
  console.log(`  Total Files:    ${report.totalFiles}`);
  console.log(`  Files Migrated: ${report.migratedFiles}`);
  console.log(`  Files Failed:   ${report.failedFiles}`);
  console.log(`  Pass Rate:      ${report.passRate.toFixed(1)}%`);
  console.log(`  Total Attempts: ${report.totalAttempts}`);
  console.log(`  Total Time:     ${formatDuration(report.totalDurationMs)}`);
  if (report.circularDependencies.length > 0) {
    console.log(`  Circular Deps:  ${report.circularDependencies.join(", ")}`);
  }
  console.log("========================================");
}

export async function migrateProject(
  targetPath: string,
  options: MigrateProjectOptions = {},
): Promise<ProjectMigrationReport> {
  const absTarget = path.resolve(targetPath);
  const concurrency = Math.max(1, options.concurrency ?? 3);
  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const runStart = Date.now();

  const scan = scanProject(absTarget);

  console.log(`[Orchestrator] Target project: ${absTarget}`);
  console.log(`[Orchestrator] Found ${scan.totalFiles} source file(s) across ${scan.waves.length} wave(s).`);
  scan.waves.forEach((wave, index) => {
    console.log(`  Wave ${index + 1}: ${wave.join(", ")}`);
  });
  if (scan.circularDependencies.length > 0) {
    console.log(
      `[Orchestrator] Warning: skipping circular dependencies: ${scan.circularDependencies.join(", ")}`,
    );
  }

  // Ensure targetPath is an initialized Git repository with a baseline commit
  const hasGitDir = fs.existsSync(path.join(absTarget, ".git"));
  let authorPrefix: string[] = [];

  if (!hasGitDir) {
    console.log("[Orchestrator] Initializing Git repository in target project...");
    const initRes = await gitExec(absTarget, ["init"]);
    if (initRes.error || initRes.status !== 0) {
      throw new Error(formatGitError(initRes, "git init failed"));
    }
    authorPrefix = await getAuthorPrefix(absTarget);
    const addRes = await gitExec(absTarget, ["add", "-A"]);
    if (addRes.error || addRes.status !== 0) {
      throw new Error(formatGitError(addRes, "git add failed"));
    }
    const commitRes = await gitExec(absTarget, [
      ...authorPrefix,
      "commit",
      "-m",
      "chore: initial baseline before TypeScript migration",
    ]);
    if (commitRes.error || commitRes.status !== 0) {
      throw new Error(formatGitError(commitRes, "baseline git commit failed"));
    }
  } else {
    authorPrefix = await getAuthorPrefix(absTarget);
    const headRes = await gitExec(absTarget, ["rev-parse", "--verify", "HEAD"]);
    if (headRes.status !== 0) {
      const addRes = await gitExec(absTarget, ["add", "-A"]);
      if (addRes.error || addRes.status !== 0) {
        throw new Error(formatGitError(addRes, "git add failed"));
      }
      const commitRes = await gitExec(absTarget, [
        ...authorPrefix,
        "commit",
        "-m",
        "chore: initial baseline before TypeScript migration",
      ]);
      if (commitRes.error || commitRes.status !== 0) {
        throw new Error(formatGitError(commitRes, "baseline git commit failed"));
      }
    }
  }

  // Switch to or create the ts-migration branch
  const branchCheck = await gitExec(absTarget, ["show-ref", "--verify", `refs/heads/${MIGRATION_BRANCH}`]);
  const checkoutArgs =
    branchCheck.status === 0
      ? ["checkout", MIGRATION_BRANCH]
      : ["checkout", "-b", MIGRATION_BRANCH];
  const checkoutRes = await gitExec(absTarget, checkoutArgs);
  if (checkoutRes.error || checkoutRes.status !== 0) {
    throw new Error(formatGitError(checkoutRes, `failed to switch to branch ${MIGRATION_BRANCH}`));
  }
  console.log(`[Orchestrator] Active branch: ${MIGRATION_BRANCH}`);

  // Ensure gradual tsconfig.json exists and is committed
  ensureGradualTsConfig(absTarget);
  const tsConfigStatus = await gitExec(absTarget, ["status", "--porcelain", "tsconfig.json"]);
  if (tsConfigStatus.stdout.trim().length > 0) {
    const addTsRes = await gitExec(absTarget, ["add", "tsconfig.json"]);
    if (addTsRes.error || addTsRes.status !== 0) {
      throw new Error(formatGitError(addTsRes, "failed to stage tsconfig.json"));
    }
    const commitTsRes = await gitExec(absTarget, [
      ...authorPrefix,
      "commit",
      "-m",
      "chore: add gradual TypeScript tsconfig.json",
    ]);
    if (commitTsRes.error || commitTsRes.status !== 0) {
      throw new Error(formatGitError(commitTsRes, "failed to commit tsconfig.json"));
    }
  }

  const runId = `run-${Date.now().toString(36)}`;
  const worktreesBaseDir = path.join(path.dirname(absTarget), ".ts-migrator-worktrees");
  const worktreeRunDir = path.join(worktreesBaseDir, runId);
  fs.mkdirSync(worktreeRunDir, { recursive: true });

  const fileMetrics: FileMigrationMetric[] = [];

  try {
    for (let waveIndex = 0; waveIndex < scan.waves.length; waveIndex++) {
      const wave = scan.waves[waveIndex];
      const waveNum = waveIndex + 1;

      console.log("");
      console.log(
        `=== Wave ${waveNum}/${scan.waves.length} (${wave.length} file(s), concurrency=${concurrency}) ===`,
      );

      // Serially create isolated worktrees to avoid .git/index.lock contention
      const workers: WaveWorker[] = [];
      for (const file of wave) {
        const safeName = file.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
        const workerBranch = `ts-mig-${runId}-w${waveNum}-${safeName}`;
        const worktreePath = path.join(worktreeRunDir, safeName);

        const wtRes = await gitExec(absTarget, [
          "worktree",
          "add",
          "-b",
          workerBranch,
          worktreePath,
          MIGRATION_BRANCH,
        ]);
        if (wtRes.error || wtRes.status !== 0) {
          throw new Error(formatGitError(wtRes, `failed to create worktree for ${file}`));
        }

        const targetNodeModules = path.join(absTarget, "node_modules");
        const worktreeNodeModules = path.join(worktreePath, "node_modules");
        if (fs.existsSync(targetNodeModules) && !fs.existsSync(worktreeNodeModules)) {
          fs.symlinkSync(
            targetNodeModules,
            worktreeNodeModules,
            process.platform === "win32" ? "junction" : "dir",
          );
        }

        workers.push({
          wave: waveNum,
          file,
          safeName,
          workerBranch,
          worktreePath,
        });
      }

      let outcomes: WorkerOutcome[] = [];
      try {
        // Run migrations in parallel up to concurrency
        outcomes = await runWithConcurrency(workers, concurrency, async (w): Promise<WorkerOutcome> => {
          const fileStart = Date.now();
          let result;
          try {
            result = await migrateFile(w.worktreePath, w.file, maxRetries, options.testCmd);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              worker: w,
              metric: {
                wave: w.wave,
                sourceFile: w.file,
                targetFile: w.file.replace(/\.jsx$/i, ".tsx").replace(/\.js$/i, ".ts"),
                success: false,
                attempts: 0,
                durationMs: Date.now() - fileStart,
                lastError: message,
              },
            };
          }

          if (result.success) {
            const addRes = await gitExec(w.worktreePath, ["add", "-A"]);
            if (addRes.error || addRes.status !== 0) {
              return {
                worker: w,
                metric: {
                  wave: w.wave,
                  sourceFile: w.file,
                  targetFile: result.targetFile,
                  success: false,
                  attempts: result.attempts,
                  durationMs: Date.now() - fileStart,
                  lastError: formatGitError(addRes, "failed to stage migrated file in worktree"),
                },
              };
            }

            const commitRes = await gitExec(w.worktreePath, [
              ...authorPrefix,
              "commit",
              "-m",
              `feat: migrate ${w.file} to ${result.targetFile}`,
            ]);
            if (commitRes.error || commitRes.status !== 0) {
              return {
                worker: w,
                metric: {
                  wave: w.wave,
                  sourceFile: w.file,
                  targetFile: result.targetFile,
                  success: false,
                  attempts: result.attempts,
                  durationMs: Date.now() - fileStart,
                  lastError: formatGitError(commitRes, "failed to commit migrated file in worktree"),
                },
              };
            }
          }

          return {
            worker: w,
            metric: {
              wave: w.wave,
              sourceFile: w.file,
              targetFile: result.targetFile,
              success: result.success,
              attempts: result.attempts,
              durationMs: Date.now() - fileStart,
              lastError: result.lastError,
            },
          };
        });

        // Serially merge successful worker branches into ts-migration
        for (const outcome of outcomes) {
          if (outcome.metric.success) {
            console.log(
              `[Wave ${waveNum}] Merging ${outcome.worker.workerBranch} into ${MIGRATION_BRANCH}...`,
            );
            const mergeRes = await gitExec(absTarget, [
              ...authorPrefix,
              "merge",
              "--no-edit",
              outcome.worker.workerBranch,
            ]);
            if (mergeRes.error || mergeRes.status !== 0) {
              await gitExec(absTarget, ["merge", "--abort"]);
              outcome.metric.success = false;
              outcome.metric.lastError = formatGitError(
                mergeRes,
                `merge failed for ${outcome.worker.workerBranch}`,
              );
              console.error(`[Wave ${waveNum}] ${outcome.metric.lastError}`);
            }
          }
          fileMetrics.push(outcome.metric);
        }
      } finally {
        // Always clean up all wave worktrees and temporary branches
        for (const w of workers) {
          const worktreeNodeModules = path.join(w.worktreePath, "node_modules");
          try {
            if (fs.lstatSync(worktreeNodeModules).isSymbolicLink()) {
              try {
                fs.unlinkSync(worktreeNodeModules);
              } catch {
                fs.rmdirSync(worktreeNodeModules);
              }
            }
          } catch {
            // node_modules link not present
          }

          const removeRes = await gitExec(absTarget, ["worktree", "remove", "--force", w.worktreePath]);
          if (removeRes.status !== 0) {
            fs.rmSync(w.worktreePath, { recursive: true, force: true });
            await gitExec(absTarget, ["worktree", "prune"]);
          }
          await gitExec(absTarget, ["branch", "-D", w.workerBranch]);
        }
      }

      // Wave-level verification on the merged target repo
      console.log(`[Wave ${waveNum}] Running post-merge verification (tsc + tests)...`);
      const waveCheck = await verifyProject(absTarget, options.testCmd);
      if (waveCheck.passed) {
        console.log(`[Wave ${waveNum}] Post-merge verification: PASSED.`);
      } else {
        console.error(
          `[Wave ${waveNum}] Post-merge verification: FAILED at stage "${waveCheck.stage}":\n${waveCheck.output}`,
        );
        break;
      }
    }
  } finally {
    fs.rmSync(worktreeRunDir, { recursive: true, force: true });
    if (fs.existsSync(worktreesBaseDir) && fs.readdirSync(worktreesBaseDir).length === 0) {
      fs.rmdirSync(worktreesBaseDir);
    }
  }

  const migratedFiles = fileMetrics.filter((m) => m.success).length;
  const failedFiles = scan.totalFiles - migratedFiles;
  const totalAttempts = fileMetrics.reduce((sum, m) => sum + m.attempts, 0);
  const passRate = scan.totalFiles > 0 ? (migratedFiles / scan.totalFiles) * 100 : 100;
  const totalDurationMs = Date.now() - runStart;
  const sequentialDurationMs = fileMetrics.reduce((sum, m) => sum + m.durationMs, 0);
  const timeSavedMs = Math.max(0, sequentialDurationMs - totalDurationMs);

  const summary: MigrationSummary = {
    branch: MIGRATION_BRANCH,
    totalWaves: scan.waves.length,
    totalFiles: scan.totalFiles,
    migratedFiles,
    failedFiles,
    passRate,
    totalAttempts,
    sequentialDurationMs,
    wallClockDurationMs: totalDurationMs,
    timeSavedMs,
    circularDependencies: scan.circularDependencies,
  };

  const reportPath = generateMigrationReport(absTarget, scan, fileMetrics, summary);
  console.log(`[Orchestrator] Generated migration report: ${reportPath}`);

  const reportStatus = await gitExec(absTarget, ["status", "--porcelain", "MIGRATION_REPORT.md"]);
  if (reportStatus.stdout.trim().length > 0) {
    const addReportRes = await gitExec(absTarget, ["add", "MIGRATION_REPORT.md"]);
    if (!addReportRes.error && addReportRes.status === 0) {
      await gitExec(absTarget, [
        ...authorPrefix,
        "commit",
        "-m",
        "docs: add automated TypeScript migration report",
      ]);
    }
  }

  let prUrl: string | undefined;
  if (options.createPr) {
    const prResult = await createPullRequest(absTarget, reportPath, MIGRATION_BRANCH);
    prUrl = prResult.url;
  }

  const report: ProjectMigrationReport = {
    targetPath: absTarget,
    branch: MIGRATION_BRANCH,
    totalWaves: scan.waves.length,
    totalFiles: scan.totalFiles,
    migratedFiles,
    failedFiles,
    passRate,
    totalAttempts,
    totalDurationMs,
    circularDependencies: scan.circularDependencies,
    fileMetrics,
    reportPath,
    prUrl,
  };

  printFinalReport(report);
  return report;
}
