import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import { Node, Project } from "ts-morph";
import type { ScanResult } from "./scanner";

export interface FileMigrationResult {
  wave: number;
  sourceFile: string;
  targetFile: string;
  success: boolean;
  attempts: number;
  durationMs: number;
  lastError?: string;
}

export interface MigrationSummary {
  branch: string;
  totalWaves: number;
  totalFiles: number;
  migratedFiles: number;
  failedFiles: number;
  passRate: number;
  totalAttempts: number;
  sequentialDurationMs: number;
  wallClockDurationMs: number;
  timeSavedMs: number;
  circularDependencies: string[];
}

export interface ExportedApiItem {
  kind: "function" | "interface" | "type" | "class" | "export-assignment";
  name: string;
  signature: string;
}

export interface ModuleApiDoc {
  file: string;
  exports: ExportedApiItem[];
}

export interface PullRequestResult {
  created: boolean;
  url?: string;
  reason: string;
}

interface SpawnOutput {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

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

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  return `${(ms / 1000).toFixed(2)}s`;
}

function buildMermaidGraph(dependencies: Record<string, string[]>): string {
  const allFiles = Array.from(
    new Set([
      ...Object.keys(dependencies),
      ...Object.values(dependencies).flat(),
    ]),
  ).sort();

  const nodeIds = new Map<string, string>();
  allFiles.forEach((file, index) => {
    nodeIds.set(file, `N${index}`);
  });

  const lines: string[] = ["```mermaid", "flowchart TD"];

  for (const file of allFiles) {
    const id = nodeIds.get(file);
    lines.push(`  ${id}["${file}"]`);
  }

  for (const file of allFiles) {
    const fromId = nodeIds.get(file);
    const deps = dependencies[file] ?? [];
    for (const dep of deps) {
      const toId = nodeIds.get(dep);
      if (fromId && toId) {
        lines.push(`  ${fromId} --> ${toId}`);
      }
    }
  }

  lines.push("```");
  return lines.join("\n");
}

export function extractModuleApis(targetPath: string, relativeTsFiles: string[]): ModuleApiDoc[] {
  const absTarget = path.resolve(targetPath);
  const project = new Project({
    compilerOptions: {
      allowJs: true,
      strict: true,
    },
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
  });

  const docs: ModuleApiDoc[] = [];

  for (const relFile of [...relativeTsFiles].sort()) {
    const absFile = path.join(absTarget, relFile);
    if (!fs.existsSync(absFile)) {
      continue;
    }

    const sourceFile = project.addSourceFileAtPath(absFile);
    const items: ExportedApiItem[] = [];

    for (const iface of sourceFile.getInterfaces()) {
      if (!iface.isExported()) {
        continue;
      }
      const typeParams = iface.getTypeParameters().map((tp) => tp.getText()).join(", ");
      const typeParamStr = typeParams ? `<${typeParams}>` : "";
      const members = iface.getMembers().map((m) => collapseWhitespace(m.getText()));
      const body = members.length > 0 ? `{ ${members.join(" ")} }` : "{}";
      items.push({
        kind: "interface",
        name: iface.getName(),
        signature: `interface ${iface.getName()}${typeParamStr} ${body}`,
      });
    }

    for (const alias of sourceFile.getTypeAliases()) {
      if (!alias.isExported()) {
        continue;
      }
      const typeParams = alias.getTypeParameters().map((tp) => tp.getText()).join(", ");
      const typeParamStr = typeParams ? `<${typeParams}>` : "";
      const typeText = collapseWhitespace(alias.getTypeNode()?.getText() ?? "unknown");
      items.push({
        kind: "type",
        name: alias.getName(),
        signature: `type ${alias.getName()}${typeParamStr} = ${typeText}`,
      });
    }

    for (const cls of sourceFile.getClasses()) {
      if (!cls.isExported()) {
        continue;
      }
      const name = cls.getName() ?? "default";
      const typeParams = cls.getTypeParameters().map((tp) => tp.getText()).join(", ");
      const typeParamStr = typeParams ? `<${typeParams}>` : "";
      const memberSigs: string[] = [];

      for (const ctor of cls.getConstructors()) {
        const params = ctor.getParameters().map((p) => collapseWhitespace(p.getText())).join(", ");
        memberSigs.push(`constructor(${params});`);
      }

      for (const method of cls.getMethods()) {
        if (method.getScope() === "private" || method.getScope() === "protected") {
          continue;
        }
        const params = method.getParameters().map((p) => collapseWhitespace(p.getText())).join(", ");
        const ret = collapseWhitespace(method.getReturnTypeNode()?.getText() ?? "void");
        memberSigs.push(`${method.getName()}(${params}): ${ret};`);
      }

      const body = memberSigs.length > 0 ? `{ ${memberSigs.join(" ")} }` : "{}";
      items.push({
        kind: "class",
        name,
        signature: `class ${name}${typeParamStr} ${body}`,
      });
    }

    for (const fn of sourceFile.getFunctions()) {
      if (!fn.isExported()) {
        continue;
      }
      const name = fn.getName() ?? "default";
      const asyncPrefix = fn.isAsync() ? "async " : "";
      const typeParams = fn.getTypeParameters().map((tp) => tp.getText()).join(", ");
      const typeParamStr = typeParams ? `<${typeParams}>` : "";
      const params = fn.getParameters().map((p) => collapseWhitespace(p.getText())).join(", ");
      const retNode = fn.getReturnTypeNode();
      const ret = retNode ? `: ${collapseWhitespace(retNode.getText())}` : "";
      items.push({
        kind: "function",
        name,
        signature: `${asyncPrefix}function ${name}${typeParamStr}(${params})${ret}`,
      });
    }

    for (const stmt of sourceFile.getVariableStatements()) {
      if (!stmt.isExported()) {
        continue;
      }
      for (const decl of stmt.getDeclarations()) {
        const init = decl.getInitializer();
        if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) {
          const name = decl.getName();
          const asyncPrefix = init.isAsync() ? "async " : "";
          const params = init.getParameters().map((p) => collapseWhitespace(p.getText())).join(", ");
          const retNode = init.getReturnTypeNode();
          const ret = retNode ? `: ${collapseWhitespace(retNode.getText())}` : "";
          items.push({
            kind: "function",
            name,
            signature: `${asyncPrefix}const ${name} = (${params})${ret} => ...`,
          });
        }
      }
    }

    for (const ea of sourceFile.getExportAssignments()) {
      const exprText = collapseWhitespace(ea.getExpression().getText());
      if (ea.isExportEquals()) {
        items.push({
          kind: "export-assignment",
          name: exprText,
          signature: `= ${exprText}`,
        });
      } else {
        items.push({
          kind: "export-assignment",
          name: "default",
          signature: `default ${exprText}`,
        });
      }
    }

    docs.push({ file: relFile, exports: items });
  }

  return docs;
}

export function generateMigrationReport(
  targetPath: string,
  scan: ScanResult,
  results: FileMigrationResult[],
  summary: MigrationSummary,
): string {
  const absTarget = path.resolve(targetPath);
  const reportPath = path.join(absTarget, "MIGRATION_REPORT.md");
  const repoName = path.basename(absTarget);
  const timeSavedPct =
    summary.sequentialDurationMs > 0
      ? ((summary.timeSavedMs / summary.sequentialDurationMs) * 100).toFixed(1)
      : "0.0";

  const migratedTsFiles = results.filter((r) => r.success).map((r) => r.targetFile);
  const moduleDocs = extractModuleApis(absTarget, migratedTsFiles);

  const lines: string[] = [
    `# TypeScript Migration Report — \`${repoName}\``,
    "",
    `- **Branch:** \`${summary.branch}\``,
    `- **Generated:** ${new Date().toISOString()}`,
    "",
    "## Summary Metrics",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Total Waves | ${summary.totalWaves} |`,
    `| Total Files | ${summary.totalFiles} |`,
    `| Files Migrated | ${summary.migratedFiles} |`,
    `| Files Failed | ${summary.failedFiles} |`,
    `| Pass Rate | ${summary.passRate.toFixed(1)}% |`,
    `| Total Attempts | ${summary.totalAttempts} |`,
    `| Sequential Work Time | ${formatDuration(summary.sequentialDurationMs)} |`,
    `| Actual Wall-Clock Time | ${formatDuration(summary.wallClockDurationMs)} |`,
    `| Time Saved (Parallelism) | ${formatDuration(summary.timeSavedMs)} (${timeSavedPct}%) |`,
    `| Circular Dependencies | ${summary.circularDependencies.length === 0 ? "None" : summary.circularDependencies.join(", ")} |`,
    "",
    "## Dependency Graph",
    "",
    buildMermaidGraph(scan.dependencies),
    "",
    "## Per-Wave File Results",
    "",
    "| Wave | Source | Target | Status | Attempts | Duration |",
    "| --- | --- | --- | --- | --- | --- |",
  ];

  for (const r of results) {
    const status = r.success ? "PASS" : "FAIL";
    lines.push(
      `| ${r.wave} | \`${r.sourceFile}\` | \`${r.targetFile}\` | ${status} | ${r.attempts} | ${formatDuration(r.durationMs)} |`,
    );
  }

  lines.push("");
  lines.push("## Exported TypeScript API Reference");
  lines.push("");

  for (const doc of moduleDocs) {
    lines.push(`### \`${doc.file}\``);
    lines.push("");
    if (doc.exports.length === 0) {
      lines.push("_No exported symbols (entrypoint module)._");
    } else {
      lines.push("```ts");
      for (const item of doc.exports) {
        lines.push(`export ${item.signature}`);
      }
      lines.push("```");
    }
    lines.push("");
  }

  fs.writeFileSync(reportPath, `${lines.join("\n").trimEnd()}\n`, "utf-8");
  return reportPath;
}

function parseGitHubRemote(remoteUrl: string): { owner: string; repo: string } | null {
  const trimmed = remoteUrl.trim();
  const match = trimmed.match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/i);
  if (!match) {
    return null;
  }
  return { owner: match[1], repo: match[2] };
}

async function detectBaseBranch(absTarget: string): Promise<string> {
  const originHead = await spawnAsync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], absTarget);
  if (originHead.status === 0 && originHead.stdout.trim()) {
    return originHead.stdout.trim().replace(/^origin\//, "");
  }

  for (const candidate of ["main", "master"]) {
    const ref = await spawnAsync("git", ["show-ref", "--verify", `refs/heads/${candidate}`], absTarget);
    if (ref.status === 0) {
      return candidate;
    }
  }

  return "main";
}

export async function createPullRequest(
  targetPath: string,
  reportPath: string,
  branchName: string,
): Promise<PullRequestResult> {
  const absTarget = path.resolve(targetPath);
  const remoteRes = await spawnAsync("git", ["remote", "get-url", "origin"], absTarget);

  if (remoteRes.error || remoteRes.status !== 0 || !remoteRes.stdout.trim()) {
    const reason = `No GitHub origin remote configured. ${path.basename(reportPath)} is ready to use as your PR description.`;
    console.log(`[PR] ${reason}`);
    return { created: false, reason };
  }

  const parsed = parseGitHubRemote(remoteRes.stdout);
  if (!parsed) {
    const reason = `Origin remote (${remoteRes.stdout.trim()}) is not a GitHub repository. ${path.basename(reportPath)} is ready to use as your PR description.`;
    console.log(`[PR] ${reason}`);
    return { created: false, reason };
  }

  const baseBranch = await detectBaseBranch(absTarget);
  const prTitle = "chore: migrate JavaScript codebase to strict TypeScript";

  const ghCheck = await spawnAsync("gh", ["--version"], absTarget);
  if (!ghCheck.error && ghCheck.status === 0) {
    const pushRes = await spawnAsync("git", ["push", "-u", "origin", branchName], absTarget);
    if (pushRes.error || pushRes.status !== 0) {
      const detail = [pushRes.stdout, pushRes.stderr].filter(Boolean).join("\n").trim();
      const reason = `Failed to push branch ${branchName}: ${detail || pushRes.error?.message || "unknown error"}. ${path.basename(reportPath)} is ready to use as your PR description.`;
      console.log(`[PR] ${reason}`);
      return { created: false, reason };
    }

    const prRes = await spawnAsync(
      "gh",
      [
        "pr",
        "create",
        "--base",
        baseBranch,
        "--head",
        branchName,
        "--title",
        prTitle,
        "--body-file",
        reportPath,
      ],
      absTarget,
    );
    if (prRes.error || prRes.status !== 0) {
      const detail = [prRes.stdout, prRes.stderr].filter(Boolean).join("\n").trim();
      const reason = `gh pr create failed: ${detail || prRes.error?.message || "unknown error"}. ${path.basename(reportPath)} is ready to use as your PR description.`;
      console.log(`[PR] ${reason}`);
      return { created: false, reason };
    }

    const url = prRes.stdout.trim();
    console.log(`[PR] Created Pull Request: ${url}`);
    return { created: true, url, reason: "Pull Request created via gh CLI." };
  }

  const token = process.env.GITHUB_TOKEN;
  if (token) {
    const pushRes = await spawnAsync("git", ["push", "-u", "origin", branchName], absTarget);
    if (pushRes.error || pushRes.status !== 0) {
      const detail = [pushRes.stdout, pushRes.stderr].filter(Boolean).join("\n").trim();
      const reason = `Failed to push branch ${branchName}: ${detail || pushRes.error?.message || "unknown error"}. ${path.basename(reportPath)} is ready to use as your PR description.`;
      console.log(`[PR] ${reason}`);
      return { created: false, reason };
    }

    try {
      const body = fs.readFileSync(reportPath, "utf-8");
      const response = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/pulls`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "ts-migrator",
        },
        body: JSON.stringify({
          title: prTitle,
          head: branchName,
          base: baseBranch,
          body,
        }),
      });

      if (!response.ok) {
        const errText = await response.text();
        const reason = `GitHub API returned ${response.status}: ${errText}. ${path.basename(reportPath)} is ready to use as your PR description.`;
        console.log(`[PR] ${reason}`);
        return { created: false, reason };
      }

      const data = (await response.json()) as { html_url?: string };
      const url = data.html_url;
      console.log(`[PR] Created Pull Request: ${url ?? "(url unavailable)"}`);
      return { created: true, url, reason: "Pull Request created via GitHub REST API." };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason = `GitHub REST API request failed: ${message}. ${path.basename(reportPath)} is ready to use as your PR description.`;
      console.log(`[PR] ${reason}`);
      return { created: false, reason };
    }
  }

  const reason = `Neither gh CLI nor GITHUB_TOKEN is available. ${path.basename(reportPath)} is ready to use as your PR description.`;
  console.log(`[PR] ${reason}`);
  return { created: false, reason };
}
