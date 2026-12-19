import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { scanProject } from "../src/scanner";

function writeFiles(rootDir: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf-8");
  }
}

describe("scanProject", () => {
  it("computes the exact 5 bottom-up waves for fixtures/legacy-shop and skips test.js", () => {
    const fixturePath = path.resolve(__dirname, "..", "fixtures", "legacy-shop");
    const result = scanProject(fixturePath);

    assert.equal(result.totalFiles, 6);
    assert.equal(result.files.includes("test.js"), false);
    assert.deepEqual(result.circularDependencies, []);
    assert.deepEqual(result.dependencies, {
      "index.js": ["models/product.js", "services/checkout.js"],
      "models/product.js": ["utils/currency.js"],
      "services/cart.js": ["models/product.js", "utils/validator.js"],
      "services/checkout.js": ["services/cart.js", "utils/currency.js"],
      "utils/currency.js": [],
      "utils/validator.js": [],
    });
    assert.deepEqual(result.waves, [
      ["utils/currency.js", "utils/validator.js"],
      ["models/product.js"],
      ["services/cart.js"],
      ["services/checkout.js"],
      ["index.js"],
    ]);
  });

  it("detects circular dependencies without hanging", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-migrator-circular-"));
    try {
      writeFiles(tempDir, {
        "a.js": `const { b } = require("./b");\nmodule.exports = { a: b + 1 };\n`,
        "b.js": `const { a } = require("./a");\nmodule.exports = { b: a + 1 };\n`,
        "leaf.js": `module.exports = { value: 42 };\n`,
      });

      const result = scanProject(tempDir);

      assert.equal(result.totalFiles, 3);
      assert.deepEqual(result.waves, [["leaf.js"]]);
      assert.deepEqual(result.circularDependencies, ["a.js", "b.js"]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves both ESM import/export-from and CommonJS require while ignoring test files", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-migrator-mixed-"));
    try {
      writeFiles(tempDir, {
        "lib/math.js": `export function add(a, b) { return a + b; }\n`,
        "lib/index.js": `export * from "./math";\n`,
        "esm-consumer.js": `import { add } from "./lib";\nexport const sum = () => add(1, 2);\n`,
        "cjs-consumer.js": `const { add } = require("./lib/math");\nmodule.exports = { double: (n) => add(n, n) };\n`,
        "app.js": `import { sum } from "./esm-consumer";\nconst cjs = require("./cjs-consumer");\nconsole.log(sum(), cjs.double(3));\n`,
        "test.js": `const assert = require("node:assert");\nassert.ok(true);\n`,
        "app.test.js": `const assert = require("node:assert");\nassert.ok(true);\n`,
        "app.spec.js": `const assert = require("node:assert");\nassert.ok(true);\n`,
        "__tests__/helper.js": `module.exports = { helper: true };\n`,
      });

      const result = scanProject(tempDir);

      assert.equal(result.totalFiles, 5);
      assert.deepEqual(result.circularDependencies, []);
      assert.deepEqual(result.dependencies, {
        "app.js": ["cjs-consumer.js", "esm-consumer.js"],
        "cjs-consumer.js": ["lib/math.js"],
        "esm-consumer.js": ["lib/index.js"],
        "lib/index.js": ["lib/math.js"],
        "lib/math.js": [],
      });
      assert.deepEqual(result.waves, [
        ["lib/math.js"],
        ["cjs-consumer.js", "lib/index.js"],
        ["esm-consumer.js"],
        ["app.js"],
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
