import fs from "fs";
import path from "path";
import { Node, Project, SyntaxKind } from "ts-morph";

export interface ScanResult {
  targetPath: string;
  totalFiles: number;
  files: string[];
  dependencies: Record<string, string[]>;
  waves: string[][];
  circularDependencies: string[];
}

const IGNORED_DIRS = new Set(["node_modules", "dist", ".git", "__tests__", "test", "tests"]);

function isTestFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower === "test.js" ||
    lower === "test.jsx" ||
    lower.endsWith(".test.js") ||
    lower.endsWith(".test.jsx") ||
    lower.endsWith(".spec.js") ||
    lower.endsWith(".spec.jsx")
  );
}

function toPosixRelative(rootDir: string, absPath: string): string {
  return path.relative(rootDir, absPath).split(path.sep).join("/");
}

function collectJsFiles(dir: string): string[] {
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        results.push(...collectJsFiles(fullPath));
      }
    } else if (entry.isFile()) {
      const lower = entry.name.toLowerCase();
      if ((lower.endsWith(".js") || lower.endsWith(".jsx")) && !isTestFile(entry.name)) {
        results.push(fullPath);
      }
    }
  }

  return results.sort();
}

function resolveLocalDependency(
  rootDir: string,
  fromAbsFile: string,
  specifier: string,
  knownFiles: Set<string>,
): string | null {
  const base = path.resolve(path.dirname(fromAbsFile), specifier);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.jsx`,
    path.join(base, "index.js"),
    path.join(base, "index.jsx"),
  ];

  for (const candidate of candidates) {
    const rel = toPosixRelative(rootDir, candidate);
    if (knownFiles.has(rel)) {
      return rel;
    }
  }

  return null;
}

export function scanProject(targetPath: string): ScanResult {
  const rootDir = path.resolve(targetPath);

  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error(`Target path is not a valid directory: ${targetPath}`);
  }

  const absFiles = collectJsFiles(rootDir);
  const files = absFiles.map((f) => toPosixRelative(rootDir, f)).sort();
  const knownFiles = new Set(files);

  const project = new Project({
    compilerOptions: {
      allowJs: true,
      checkJs: false,
    },
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
  });

  for (const absFile of absFiles) {
    project.addSourceFileAtPath(absFile);
  }

  const rawDeps = new Map<string, string[]>();

  for (const sourceFile of project.getSourceFiles()) {
    const absFile = path.resolve(sourceFile.getFilePath());
    const relFile = toPosixRelative(rootDir, absFile);
    const deps = new Set<string>();

    const addIfLocal = (specifier: string | undefined) => {
      if (!specifier || !specifier.startsWith(".")) {
        return;
      }
      const resolved = resolveLocalDependency(rootDir, absFile, specifier, knownFiles);
      if (resolved) {
        deps.add(resolved);
      }
    };

    for (const importDecl of sourceFile.getImportDeclarations()) {
      addIfLocal(importDecl.getModuleSpecifierValue());
    }

    for (const exportDecl of sourceFile.getExportDeclarations()) {
      addIfLocal(exportDecl.getModuleSpecifierValue());
    }

    for (const callExpr of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const expr = callExpr.getExpression();
      if (Node.isIdentifier(expr) && expr.getText() === "require") {
        const [firstArg] = callExpr.getArguments();
        if (
          firstArg &&
          (Node.isStringLiteral(firstArg) || Node.isNoSubstitutionTemplateLiteral(firstArg))
        ) {
          addIfLocal(firstArg.getLiteralValue());
        }
      }
    }

    rawDeps.set(relFile, Array.from(deps).sort());
  }

  const dependencies: Record<string, string[]> = {};
  for (const file of files) {
    dependencies[file] = rawDeps.get(file) ?? [];
  }

  // Kahn's algorithm for bottom-up migration waves
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const file of files) {
    inDegree.set(file, dependencies[file].length);
    dependents.set(file, []);
  }

  for (const file of files) {
    for (const dep of dependencies[file]) {
      dependents.get(dep)?.push(file);
    }
  }

  let currentWave = files.filter((file) => (inDegree.get(file) ?? 0) === 0).sort();
  const waves: string[][] = [];
  const placed = new Set<string>();

  while (currentWave.length > 0) {
    waves.push(currentWave);
    const nextWave: string[] = [];

    for (const file of currentWave) {
      placed.add(file);
      for (const dependent of dependents.get(file) ?? []) {
        const remaining = (inDegree.get(dependent) ?? 0) - 1;
        inDegree.set(dependent, remaining);
        if (remaining === 0) {
          nextWave.push(dependent);
        }
      }
    }

    currentWave = nextWave.sort();
  }

  const circularDependencies = files.filter((file) => !placed.has(file)).sort();

  return {
    targetPath,
    totalFiles: files.length,
    files,
    dependencies,
    waves,
    circularDependencies,
  };
}
