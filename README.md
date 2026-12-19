[![CI](https://github.com/AhmedIbrahim20061/ts-migrator/actions/workflows/ci.yml/badge.svg)](https://github.com/AhmedIbrahim20061/ts-migrator/actions/workflows/ci.yml)

# ts-migrator

An autonomous, wave-based JavaScript-to-TypeScript migration CLI that converts legacy CommonJS and ESM repositories into strict TypeScript—safely, in parallel, and with automated verification and documentation.

## Why ts-migrator?

Migrating a large JavaScript codebase to strict TypeScript all at once causes cascading type errors, broken tests, and noisy diffs. **ts-migrator** treats migration as a graph-ordered compiler pipeline:

- **AST Dependency Wave Planning** — Parses `.js`/`.jsx` imports (`import`, `export from`, and CommonJS `require()`) with `ts-morph`, skips test harnesses (`test.js`, `*.test.js`, `*.spec.js`, `__tests__/`), detects circular dependencies, and uses Kahn's algorithm to schedule bottom-up migration waves so leaf modules are typed before their callers.
- **Git Worktree Parallelism** — Runs each wave concurrently across isolated sibling Git worktrees on temporary branches, merging clean commits back onto `ts-migration` and verifying the combined tree after every wave.
- **Self-Healing Verification Loop** — Runs `tsc --noEmit` and behavioral tests (`tsx --test test.js`) after each file conversion, feeding exact compiler or test errors back to the Antigravity CLI (`agy`) until checks pass.
- **Security & Diff Guardrail** — Invokes `agy` with `--sandbox` and enforces a Git Diff Guardrail (`git status --porcelain -uall`): any modification outside the assigned `.js` deletion + `.ts` creation is automatically reverted and retried.
- **Automated Reporting & PRs** — Uses `ts-morph` to inspect migrated modules and generate `MIGRATION_REPORT.md` containing metrics, a Mermaid dependency graph, wave results, and an Exported TypeScript API Reference—optionally pushing the branch and opening a GitHub Pull Request (`--pr`).

## Architecture

```mermaid
flowchart LR
  A["1. AST Scanner (ts-morph + Kahn's Algo)"] --> B["2. Wave Orchestrator (Git Worktrees)"]
  B --> C["3. Migrator + Guardrail (agy --sandbox)"]
  C --> D["4. Verifier & Reporter (tsc + tests + PR)"]
  D -->|"Retry on failure"| C
```

## Quickstart

### Prerequisites

- **Node.js** 20+ (tested on Node 26 LTS)
- **Git**
- **Antigravity CLI (`agy`)** authenticated locally for running migrations

### Install & Build

```bash
npm install
npm run build
npm test
```

After building, the compiled CLI binary is available at `./dist/index.js` (`"bin": { "ts-migrator": "./dist/index.js" }`).

## CLI Usage

### 1. Scan a repository and print migration waves

```bash
npm run dev -- scan ./fixtures/legacy-shop
```

### 2. Migrate a single file (with self-healing retries)

```bash
npm run dev -- migrate ./my-app --file utils/currency.js
```

### 3. Migrate an entire repository wave-by-wave in parallel

```bash
npm run dev -- migrate ./my-app --concurrency 3 --retries 3
```

### 4. Migrate a real-world repo with a custom test runner (`--test-cmd`)

Automatically injects a `tsx` loader into `NODE_OPTIONS` so existing runners like Mocha can `require()` newly migrated `.ts` files alongside untouched `.js` files (including explicit `.js` imports and `package.json` `"exports"` entries), and links `node_modules` into each isolated worker worktree.

```bash
npm run dev -- migrate ./my-app --concurrency 4 --test-cmd "npm test"
```

### 5. Migrate and open a GitHub Pull Request

Requires either the `gh` CLI (authenticated) or `GITHUB_TOKEN` in the environment with a GitHub `origin` remote. Otherwise, `MIGRATION_REPORT.md` is still committed to `ts-migration` and ready to use as a PR description.

```bash
npm run dev -- migrate ./my-app --concurrency 3 --pr
```

### Using the built binary

```bash
node ./dist/index.js scan ./fixtures/legacy-shop
```

## Verified Benchmarks

### Real-World OSS: [`expressjs/body-parser`](https://github.com/expressjs/body-parser) (v2.4.0)

Live run of `npm run dev -- migrate ./.sandbox/oss-benchmark --concurrency 4 --test-cmd "npm test"`:

| Metric | Result |
| --- | --- |
| Waves | 3 (`test/` excluded automatically) |
| Source Files | 7 |
| Files Migrated | **7 / 7** |
| Pass Rate | **100.0%** (every file passed on Attempt 1, 0 retries) |
| Total Attempts | 7 |
| Sequential Work Time | 1082.07s |
| Actual Wall-Clock Time | **571.18s** (**47.2% faster** / 510.89s saved via 4-way parallelism) |
| Verification | `tsc --noEmit` + **298/298 Mocha tests passing** (4 pending, `--check-leaks`) |

| Wave | File | Result | Attempts | Duration |
| --- | --- | --- | --- | --- |
| 1 | `lib/read.js` -> `lib/read.ts` | PASS | 1 | 257.02s |
| 1 | `lib/utils.js` -> `lib/utils.ts` | PASS | 1 | 114.64s |
| 2 | `lib/types/json.js` -> `lib/types/json.ts` | PASS | 1 | 168.61s |
| 2 | `lib/types/raw.js` -> `lib/types/raw.ts` | PASS | 1 | 136.96s |
| 2 | `lib/types/text.js` -> `lib/types/text.ts` | PASS | 1 | 113.84s |
| 2 | `lib/types/urlencoded.js` -> `lib/types/urlencoded.ts` | PASS | 1 | 154.59s |
| 3 | `index.js` -> `index.ts` | PASS | 1 | 136.40s |

### Built-In Fixture: `fixtures/legacy-shop`

Real end-to-end run of `npm run dev -- migrate ./.sandbox/legacy-shop-full --concurrency 2`:

| Metric | Result |
| --- | --- |
| Waves | 5 |
| Source Files | 6 (`test.js` kept untouched as behavioral truth) |
| Files Migrated | 6 / 6 |
| Pass Rate | **100.0%** (every file passed on attempt 1) |
| Total Attempts | 6 |
| Cumulative File Time | 313.11s |
| Actual Wall-Clock Time | **274.70s** (38.41s / 12.3% saved via Wave 1 parallelism) |
| Verification | `tsc --noEmit` + 14/14 `node:test` assertions passing after every wave |

| Wave | File | Result | Attempts | Duration |
| --- | --- | --- | --- | --- |
| 1 | `utils/currency.js` -> `utils/currency.ts` | PASS | 1 | 42.44s |
| 1 | `utils/validator.js` -> `utils/validator.ts` | PASS | 1 | 49.80s |
| 2 | `models/product.js` -> `models/product.ts` | PASS | 1 | 53.57s |
| 3 | `services/cart.js` -> `services/cart.ts` | PASS | 1 | 58.16s |
| 4 | `services/checkout.js` -> `services/checkout.ts` | PASS | 1 | 57.14s |
| 5 | `index.js` -> `index.ts` | PASS | 1 | 52.00s |

## Project Structure

- `src/scanner.ts` — AST dependency graph builder, test-file filter, cycle detector, and Kahn's wave scheduler
- `src/verifier.ts` — Async `tsc --noEmit` and `tsx --test` verifier
- `src/migrator.ts` — Single-file async `agy` runner with `--sandbox`, Git Diff Guardrail, and retry loop
- `src/orchestrator.ts` — Wave-by-wave parallel Git worktree orchestrator and branch merger
- `src/reporter.ts` — `ts-morph` API doc extractor, `MIGRATION_REPORT.md` generator, and GitHub PR helper
- `src/index.ts` — `commander` CLI entrypoint
- `tests/scanner.test.ts` — Unit tests for scanning, wave ordering, mixed ESM/CJS resolution, and cycle detection
- `fixtures/legacy-shop/` — Legacy CommonJS sample app + `node:test` suite
