import { Command } from "commander";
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

program.parse(process.argv);
