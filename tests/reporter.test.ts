import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { extractModuleApis } from "../src/reporter";

describe("extractModuleApis", () => {
  it("captures CommonJS export = assignments cleanly", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-migrator-reporter-"));
    try {
      fs.writeFileSync(
        path.join(tempDir, "index.ts"),
        `const bodyParser = Object.assign(function bodyParser() {}, { json: () => {} });\nexport = bodyParser;\n`,
        "utf-8",
      );
      fs.writeFileSync(
        path.join(tempDir, "utils.ts"),
        `export function normalize(value: string): string { return value.trim(); }\n`,
        "utf-8",
      );

      const docs = extractModuleApis(tempDir, ["index.ts", "utils.ts"]);

      assert.equal(docs.length, 2);
      assert.deepEqual(docs[0], {
        file: "index.ts",
        exports: [
          {
            kind: "export-assignment",
            name: "bodyParser",
            signature: "= bodyParser",
          },
        ],
      });
      assert.deepEqual(docs[1], {
        file: "utils.ts",
        exports: [
          {
            kind: "function",
            name: "normalize",
            signature: "function normalize(value: string): string",
          },
        ],
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
