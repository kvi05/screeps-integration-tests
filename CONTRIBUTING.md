# Contributing to screeps-integration-tests

Thanks for your interest in contributing! This document covers how to set up your
environment, follow conventions, and submit changes.

## Development setup

Use Node.js 24 LTS for development. Install Git and the
[native server prerequisites](./docs/GETTING-STARTED.md#requirements).

```bash
git clone https://github.com/kvi05/screeps-integration-tests.git
cd screeps-integration-tests
npm run setup   # runs npm ci using the tracked package-lock.json
node bin/screeps-integration-tests.js demo
```

After changing the Viewer client, run `npm run viewer:build` and commit
`src/tools/viewer/dist/` alongside the source. The npm package ships the
generated files and the example bot, and excludes the Vite project.

`npm run setup` works before dependencies are installed. It explains common
Python and C++ detection failures and prints the npm log path when available.
Run `npm ci` directly for the full installer output.

**Engine snapshot after Node.js upgrades.** `@screeps/driver` ships a
prebuilt V8 snapshot that only works with the exact V8 version it was built
with. After a Node.js patch upgrade, engine processes would crash or hang;
`ensureEngineSnapshotCompat` now regenerates the snapshot automatically
(stamp-guarded, lock-serialised), once per run before workers are forked.

## Project structure at a glance

```
bin/                      # CLI entry points
src/
├── lib/                  # Framework implementation (7 layers)
│   ├── config/           #   Config loading, CLI parsing
│   ├── runtime/          #   ScreepsServer wrapper, ports, bots
│   ├── orchestration/    #   createWorld, helpers, events, finalisation
│   ├── builders/         #   spec constructors (pure) + materialize (DB-aware)
│   ├── observers/        #   Stateless DB readers
│   ├── assertions/       #   Bot-behaviour assertions + metrics
│   └── fixtures/         #   Room fixture registry
├── public/               # Sub-path re-exports (zero logic — see §Sub-path exports)
├── tools/                # Capture and cache utilities
├── index.js              # Main entry point
├── runScenario.js        #   Worker entry for child_process.fork
└── constants/            # Screeps game constants
profiles/                 # Performance profiles
tests/                    # Jest unit tests of the framework itself
examples/
├── scenarios/            # Integration test scenarios (*.scenario.js)
├── mock-bot/             # Minimal bot used by self-test scenarios
└── fixtures/             # Example room/memory fixtures
docs/                     # Detailed guides (architecture, API reference, fixtures)
```

For a deep dive into the architecture, see
[docs/INTEGRATION-TESTS.md](./docs/INTEGRATION-TESTS.md).

## Development workflow

The `npm run check` command runs the full pipeline:

```
lint → format:check → viewer build → unit tests → integration tests → viewer tests
```

Scripts are grouped by prefix — run `npm run help` for the annotated catalog.

### Unified — daily drivers

| Command                          | What it does                           |
| -------------------------------- | -------------------------------------- |
| `npm run check`                  | Full CI pipeline                       |
| `npm test`                       | Jest unit tests (`tests/**/*.test.js`) |
| `npm run test:integration`       | All integration scenarios              |
| `npm run test:integration:smoke` | Smoke test only (`--only smoke-empty`) |
| `npm run viewer`                 | Browser viewer UI (Scenario Manager)   |

### Quality

| Command                | What it does               |
| ---------------------- | -------------------------- |
| `npm run lint`         | ESLint across all JS files |
| `npm run lint:fix`     | ESLint with auto-fixes     |
| `npm run format`       | Prettier — write           |
| `npm run format:check` | Prettier — check only      |

### Viewer client

| Command                | What it does                                    |
| ---------------------- | ----------------------------------------------- |
| `npm run viewer:build` | Install + build the client (Vite → viewer/dist) |
| `npm run viewer:test`  | Vitest tests for the viewer client              |
| `npm run viewer:dev`   | Vite dev server with HMR (see docs/VIEWER.md)   |

### Precise — tools & variants

| Command                              | What it does                       |
| ------------------------------------ | ---------------------------------- |
| `npm run test:integration:profiling` | Scenarios with callgrind profiling |
| `npm run fixture:capture`            | Capture a memory fixture           |

## Code conventions

### Module system

- Use CommonJS and `'use strict';` in the framework, CLI and Node.js tools.
- The Viewer client is a separate ES module package under `src/tools/viewer/client/`.

### Typedefs

- **Reusable** `@typedef` declarations → `src/lib/types.js`.
- **Local-only** typedefs (used in a single file) → declare in that file.
- Reference centralised types via `import('./types').TypeName`.

### File naming

| Pattern         | Purpose               |
| --------------- | --------------------- |
| `camelCase.js`  | Source files          |
| `*.test.js`     | Jest unit tests       |
| `*.scenario.js` | Integration scenarios |
| `*.room.js`     | Room fixtures         |
| `*.memory.json` | Memory fixtures       |

### JSDoc for `src/public/*.js`

Every public re-export file follows a strict template. Use
`src/public/assertions.js` as the canonical reference. The template requires:

- `@file` — one-line description
- `Responsibility:` — 1–3 sentences
- `**Available functions:**` — markdown table of exports
- `@example` — minimal usage example
- `@module screeps-integration-tests/<subpath>`

## Sub-path exports (trickle-down pattern)

Every public sub-path export follows a **three-point trickle-down** pattern.
When adding a new API surface, you must synchronise all three:

```
src/lib/X.js          ← implementation (contains the actual logic)
    ↓
src/public/X.js       ← thin re-export (no logic, only require + module.exports)
    ↓
package.json "exports"  ← package entry mapping
```

The rule: **`public/*.js` contains zero implementation logic** — only
`require()` and `module.exports`. This keeps the public API layer
auditable and prevents accidental coupling to internal modules.

### Step 1 — Implementation (`src/lib/X.js`)

Create the module in the appropriate subdirectory under `src/lib/`. See the
[project structure](#project-structure-at-a-glance) for guidance on which
directory fits your feature.

### Step 2 — Public re-export (`src/public/X.js`)

Create a thin re-export file following the JSDoc template:

```js
'use strict';

/**
 * @file <one-line description of what this sub-path exports>
 *
 * Responsibility:
 *   <1–3 sentences about the module's purpose>
 *
 * **Available functions:**
 *
 * | Function | Purpose |
 * |---|---|
 * | `doSomething()` | Brief description |
 *
 * @example
 * const { doSomething } = require('screeps-integration-tests/<subpath>');
 * doSomething(...);
 *
 * @module screeps-integration-tests/<subpath>
 */

const { doSomething } = require('../lib/<path>/X');
module.exports = { doSomething };
```

Use `src/public/assertions.js` as a reference — it is the canonical
example of the template.

### Step 3 — `package.json` `"exports"`

Add a new entry:

```json
"./<subpath>": "./src/public/X.js"
```

The key must match the `@module` tag and the `require()` path consumers use.

## Testing

### Unit tests

Jest, in `tests/`. Run with `npm test`. Each `src/lib/<layer>/X.js` should have
a corresponding `tests/X.test.js`.

### Integration scenarios

Run with `npm run test:integration`. Scenarios live in `examples/scenarios/`
(self-tests) or a consumer-configured `scenariosDir`. The runner discovers
`*.scenario.js` files automatically.

**Scenario contract:** every scenario exports `{ run(opts) }` where `run` is
async. Always wrap the body in `try { ... } finally { await world.dispose(); }`.

**Naming:** `<area>-<subject>.scenario.js` (e.g. `defense-invader-rcl3`,
`logistics-refill`, `regression-issue-42`).

See [docs/GETTING-STARTED.md](./docs/GETTING-STARTED.md) for a step-by-step
walkthrough and `examples/scenarios/_template.js` for a ready-to-copy template.

### Fixtures

Room and memory fixtures let you reuse setup across scenarios instead of
repeating spec calls. See [docs/FIXTURES-GUIDE.md](./docs/FIXTURES-GUIDE.md).

## Adding new features

### New assertion

```js
// src/lib/assertions/assertions.js
function assertMyCondition(report, opts) {
    // ... specific logic
    assert.ok(condition, 'description if test fails');
}
module.exports = { ..., assertMyCondition };
```

Re-export via `src/public/assertions.js` (if public). Add a test in `tests/assertions.test.js`.

### New metric

1. Add the field to `collectMetrics()` in `src/lib/observers/metrics.js`.
2. Scalar fields automatically appear in CSV export.
3. Non-scalar fields (e.g. `creepsByRole`) need format handling in
   `src/lib/assertions/metricsReport.js`.
4. Add a unit test in `tests/`.

### New room fixture

See [docs/FIXTURES-GUIDE.md](./docs/FIXTURES-GUIDE.md#2-room-fixtures).

### New memory fixture

See [docs/FIXTURES-GUIDE.md](./docs/FIXTURES-GUIDE.md#5-creating-or-updating-a-memory-fixture).

### New scenario

See [docs/GETTING-STARTED.md](./docs/GETTING-STARTED.md#writing-a-scenario).

## Pull request checklist

- [ ] `npm run check` passes locally
- [ ] Public API has NOT changed — or changes are documented in the PR
      description
- [ ] New public exports follow the [trickle-down pattern](#sub-path-exports-trickle-down-pattern)
- [ ] New code has test coverage (unit test or scenario)
- [ ] Update affected guides, examples, [agent instructions](./AGENTS.md) and project skills alongside the code.
- [ ] Record user-visible changes under `[Unreleased]` in `CHANGELOG.md`.
- [ ] Breaking changes are described explicitly

## License

By contributing to this project, you agree that your contributions will be licensed under the [MIT License](./LICENSE).

## Issue reporting

Found a bug or have a feature request? Please open an issue with a clear description, steps to reproduce (for bugs), and the expected vs. actual behavior.
