#!/usr/bin/env node
import { Command } from "commander";
import { migrateFile } from "./migrator";
import { migrateProject } from "./orchestrator";
import { scanProject } from "./scanner";

const program = new Command();

program
  .name("ts-migrator")
  .version("0.1.0");

program
  .command("scan <targetPath>")
  .action((targetPath: string) => {
    try {
      const result = scanProject(targetPath);

      console.log(`Scanning project at: ${result.targetPath}`);
      console.log(`Total .js/.jsx files found: ${result.totalFiles}`);
      console.log("");
      console.log("Dependencies:");
      for (const file of result.files) {
        const deps = result.dependencies[file];
        if (deps.length === 0) {
          console.log(`  - ${file} -> (none)`);
        } else {
          console.log(`  - ${file} -> ${deps.join(", ")}`);
        }
      }

      console.log("");
      console.log("Migration Waves:");
      result.waves.forEach((wave, index) => {
        console.log(`  Wave ${index + 1}: ${wave.join(", ")}`);
      });

      console.log("");
      if (result.circularDependencies.length > 0) {
        console.log("Circular Dependency Warnings:");
        for (const file of result.circularDependencies) {
          console.log(`  ! ${file}`);
        }
      } else {
        console.log("Circular Dependencies: None detected.");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error scanning project: ${message}`);
      process.exitCode = 1;
    }
  });

program
  .command("migrate <targetPath>")
  .option("-f, --file <relativeFile>", "Relative path to a single .js/.jsx file to migrate")
  .option("-c, --concurrency <n>", "Max parallel workers per wave", "3")
  .option("-r, --retries <n>", "Max self-healing retries per file", "3")
  .option("--test-cmd <command>", "Custom shell command to run the target project's test suite")
  .option("--pr", "Push branch and open a GitHub Pull Request using MIGRATION_REPORT.md", false)
  .action(
    async (
      targetPath: string,
      options: { file?: string; concurrency: string; retries: string; testCmd?: string; pr?: boolean },
    ) => {
    try {
      const concurrency = Number.parseInt(options.concurrency, 10);
      const maxRetries = Number.parseInt(options.retries, 10);

      if (Number.isNaN(concurrency) || concurrency < 1) {
        throw new Error(`Invalid --concurrency value: ${options.concurrency}. Must be a positive integer.`);
      }
      if (Number.isNaN(maxRetries) || maxRetries < 0) {
        throw new Error(`Invalid --retries value: ${options.retries}. Must be a non-negative integer.`);
      }

      if (options.file) {
        const result = await migrateFile(targetPath, options.file, maxRetries, options.testCmd);
        console.log("");
        console.log("Migration Summary:");
        console.log(`  Target File: ${result.targetFile}`);
        console.log(`  Success: ${result.success}`);
        console.log(`  Attempts: ${result.attempts}`);
        if (result.lastError) {
          console.log(`  Last Error: ${result.lastError}`);
        }
        if (!result.success) {
          process.exitCode = 1;
        }
        return;
      }

      const report = await migrateProject(targetPath, {
        concurrency,
        maxRetries,
        createPr: Boolean(options.pr),
        testCmd: options.testCmd,
      });
      if (report.failedFiles > 0) {
        process.exitCode = 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error migrating: ${message}`);
      process.exitCode = 1;
    }
  });

void program.parseAsync(process.argv);
