# Contributing to screeps-integration-tests

Thanks for your interest in contributing! This document covers how to set up your
environment, follow conventions, and submit changes.

## Development setup

Use Node.js 24 LTS for development. Install Git and the
[native server prerequisites](./docs/GETTING-STARTED.md#requirements).

```bash
git clone https://github.com/kvi05/screeps-integration-tests.git
cd screeps-integration-tests
npm run setup   # runs npm ci and applies the engine patches
node bin/screeps-integration-tests.js demo
```

After changing the Viewer client, run `npm run viewer:build` and commit
`src/tools/viewer/dist/` alongside the source. The npm package ships the
generated files and the example bot, and excludes the Vite project.

`npm run setup` works before dependencies are installed. It explains common
Python and C++ detection failures and prints the npm log path when available.
Run `npm ci` directly for the full installer output.

## Engine installation

The engine packages and the `screeps` runtime bundle build tool are pinned
directly in `package.json` and the lockfile.
Install with npm scripts enabled to build the vendor native modules and runtime
bundle. `npm run setup` applies the patches after `npm ci` completes.
CLI preflight and direct library startup synchronously apply and verify the
patches before loading engine roles. For an incompatible or partially
patched tree, reinstall with `npm run setup` in a checkout or `npm ci` in the
consumer project when it has a lockfile.

To update the engine, change the exact dependency versions and regenerate the
lockfile with scripts disabled while preparing the manifest. Run
`npm ci --ignore-scripts` followed by `npm rebuild @screeps/driver isolated-vm`
and `npm rebuild screeps` to build the clean runtime bundle. Inspect the
resolved role paths and update `src/lib/runtime/engineManifest.json` with the
new versions, entry points and file fingerprints. Compute SHA-256 over UTF-8
text after replacing CRLF with LF. For example, from the repository root,
replace `FILE` with the resolved vendor file path.

```bash
node -e "const fs = require('node:fs'); const { createHash } = require('node:crypto'); console.log(createHash('sha256').update(fs.readFileSync(process.argv[1], 'utf8').replaceAll('\r\n', '\n')).digest('hex'))" FILE
```

Include every file used by a patch and the
files needed to verify the role entry points. Preserve the upstream origin and
license for each patch. In `patches[package][relative]`, set `sha256` to the
expected patched fingerprint and `edits` to ordered `{ from, to }` replacements.
Each `from` must occur exactly once in the preceding result. Record `origin`
and `license` alongside the edits. Keep the clean fingerprints in `files`.
The mockup launcher's environment forwarding is the first patch in this set.

Reinstall with scripts enabled and run `npm run check`. Verify the packed
archive in a clean project with `scripts/check-package.js` and `sit demo`.
Pass `--compare-checkout` to compare its role inventory with the installed checkout.
Check all flags off, all on and a mixed selection when adding a patch, using
the independent [optimization switches](./docs/CONFIG.md#optimization-switches).
Retain the legacy path for each disabled flag. The snapshot stamp includes
the driver bundle hash, so a changed bundle triggers regeneration on the same
Node/V8 version.

**Engine snapshot after Node.js upgrades.** `@screeps/driver` ships a
prebuilt V8 snapshot that only works with the exact V8 version it was built
with. After a Node.js patch upgrade, engine processes would crash or hang;
`ensureEngineSnapshotCompat` regenerates the snapshot automatically when the
runtime version or driver bundle changes. Regeneration is lock-serialised
before workers are forked.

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

### Tick performance benchmark

Run the benchmark from the repository root with Node 24. From a clean
checkout, install dependencies and run the smoke scenario once to prepare the
engine snapshot for the installed Node/V8 version.

```bash
npm run setup
npm run test:integration:smoke
node scripts/benchmark-ticks.js --quick --output ticks-quick.json
node scripts/benchmark-ticks.js --output ticks-baseline.json
```

The baseline pairs direct engine ticks with full headless SIT steps on the
same one-room and 25-room workloads. Each world runs in a fresh worker. The
default is five pairs per workload, alternating engine/SIT and SIT/engine.
Each worker times the first tick separately, warms up for 50 ticks and times
500 more. The quick series uses one pair, 3 warmup ticks and 8 measured ticks.
Use the baseline on an otherwise idle machine. Allow up to tens of minutes for
the default series. The [recorded baseline](./docs/benchmarks/ticks-baseline.json)
contains the machine, revisions, settings and individual measurements.

| Profile             | Scope                                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseline`          | Paired direct engine and headless SIT steps for 1 and 25 active rooms                                                                              |
| `cold`              | World setup, the first SIT tick and disposal in each fresh worker                                                                                  |
| `engine`            | Direct `server.tick()` using the same initialized world and engine crash guard                                                                     |
| `headless`          | Full SIT steps with room and bot sampling disabled                                                                                                 |
| `event-logs`        | Paired headless steps with per-room vs. batch event log RPCs in the same checkout                                                                  |
| `room-observations` | Paired headless steps with legacy vs. shared room object observations. Runs both room counts with sampling off, every tick and every third tick.   |
| `metrics`           | Full SIT steps with room and bot sampling enabled. Set the interval with `--metrics-every N`.                                                      |
| `viewer`            | Unthrottled live Viewer with a loopback SSE client. Includes server-side frame and Memory handling.                                                |
| `viewer-objects`    | Paired Viewer runs with shared `rooms.objects` reads disabled/enabled, one loopback SSE client, and matched 100-object workloads in 1/25 rooms.    |
| `viewer-sse`        | Paired Viewer runs with shared SSE frame serialization disabled/enabled. Uses 1/25 rooms with zero, one and three loopback clients.                |
| `code-cache`        | Paired headless runs with active code caching off/on and JSON RPC. Uses a small module, a 1.5 MiB module and a four-bot world.                     |
| `engine-rpc`        | Paired JSON and V8 storage RPC runs in separate processes, with the code cache off. Uses one small bot and a 25-room world with a large bundle.    |
| `engine-in-process` | Paired engine process layouts on 1 and 25 rooms, with all other optimizations off. Supports fixed `--jobs` and `--scenarios` for suite throughput. |
| `room-guard`        | Paired headless ticks and concurrent driver lookups on a cold cache, at the TTL boundary and after expiry.                                         |
| `suite`             | Batch of fresh headless worlds and total wall time. Use `--jobs N` and `--scenarios N`.                                                            |

The `simple-1room` and `simple-25rooms` workloads run one bot that records
`Game.time`. Choose `synthetic-1room` or `synthetic-25rooms` to exercise a
deterministic 1 MiB main module. Use `dense-25rooms` for four bots, 25 rooms with
structures and creeps, and harvest events. Pass `--workload` once per workload.

```bash
node scripts/benchmark-ticks.js --profile cold --quick --workload synthetic-1room
node scripts/benchmark-ticks.js --profile metrics --workload dense-25rooms --metrics-every 5 --quick
node scripts/benchmark-ticks.js --profile room-observations --runs 5 --output ticks-room-observations.json
node scripts/benchmark-ticks.js --profile viewer --workload simple-25rooms --quick
node scripts/benchmark-ticks.js --profile viewer-objects --runs 3 --warmup 6 --ticks 40 --output ticks-viewer-objects.json
node scripts/benchmark-ticks.js --profile viewer-sse --runs 3 --warmup 4 --ticks 25 --output ticks-viewer-sse.json
node scripts/benchmark-ticks.js --profile code-cache --runs 5 --warmup 10 --ticks 50 --output ticks-code-cache.json
node scripts/benchmark-ticks.js --profile engine-rpc --runs 5 --warmup 10 --ticks 50 --output ticks-engine-rpc.json
node scripts/benchmark-ticks.js --profile engine-in-process --runs 3 --warmup 10 --ticks 30 --jobs 2 --scenarios 2 --output ticks-engine-in-process.json
node scripts/benchmark-ticks.js --profile room-guard --runs 5 --warmup 10 --ticks 50 --output ticks-room-guard.json
node scripts/benchmark-ticks.js --profile suite --jobs 2 --scenarios 4 --workload simple-1room --quick
```

The `code-cache` profile reports first, warmup, post-update and measured ticks
separately. A probe in the engine runner records `users.code` RPC counts,
response frame bytes, read time and runtime data assembly time. Each run
updates the active modules through storage after warmup and checks that every
bot continues with the new code and its previous Memory. Paired comparisons
use matching game state and full headless tick times. The probe runs bots
sequentially within the runner to avoid a cold-start race in the vendor's
accessible-room cache. Storage, runner and processor remain separate processes.

The `engine-rpc` profile pairs JSON and V8 on a small one-room workload and
a 25-room workload with a 1.5 MiB module. It keeps active code caching off
and storage, runner and processor in separate processes. Both variants run one
bot at a time in the runner to avoid the vendor's cold accessible-room cache
race. The probe verifies the effective codec and reports warm tick time,
bytes per tick in each direction including frame headers, and CPU time per role. Validate matching
game-state fingerprints before interpreting the measurements. In an engine
mode that calls storage directly, those calls contribute no socket frames.

The `engine-in-process` profile records startup and both raw engine and full
tick latency in fresh scenario workers. It checks the observed process layout
and verifies matching game-state fingerprints. CPU time and summed resident
memory cover the engine children identified by the runtime. CPU is the
difference between samples before the first tick and after the last tick.
Reported RSS is the higher of the two summed samples. Process probes run
outside timed ticks. Suite throughput includes process sampling, validation
and worker startup and cleanup. Use `--jobs 1 --scenarios 1` for isolated
latency runs and fixed values across both variants for a concurrent suite.

The `room-guard` profile alternates `engineRoomGuard` in fresh workers.
Compare full ticks in `phases.first` and `phases.measured` after checking
the game-state fingerprints. After game validation a separate probe loads
the installed driver's lookup with a private clock and the world's storage
connection. Each measured tick adds one probe repetition with a fresh cache.
Four simultaneous callers read the original list on cold start and at
60,000 ms. At 60,001 ms the storage list changes to `[]` for the refresh.
The probe restores the original value after each repetition. The `roomGuard`
section reports batch p50/p95, storage reads and the fraction of missing
or stale replies. These controlled races measure lookup behavior separately
from live tick latency.

The `room-observations` profile keeps `batchEventLogs` at the resolved
`SIT_OPT_BATCH_EVENT_LOGS` setting for every variant. It pairs the
`batchRoomObservations` switch within each workload and metric cadence. The
report includes room-object database call counts, estimated UTF-8 bytes from
serialized responses, database-call time, observation time and full tick time.
Database-call time ends before the byte estimate is serialized. The estimate
adds a small measurement cost to observation and full-tick times. It fingerprints
the workload observation, final RCL and sampled room metrics to check that paired
variants produce the same result. Run this profile on an otherwise idle machine. Use
`--quick` for a smoke run, then use repeated pairs for comparison.

The `viewer-objects` profile alternates `SIT_OPT_VIEWER_SHARED_OBJECT_READ`
for `viewer-100objects-1room` and `simple-25rooms`. Each variant uses one
loopback SSE client; all other optimization requests, including SSE
serialization, stay fixed. Both workloads contain 100 objects: the one-room
workload has one controller, two sources, one spawn and 96 roads; the 25-room
workload has four objects in each room. Reports include `rooms.objects` read counts, estimated
response bytes and read duration, `afterTick` timing, full tick timing and
frame delivery latency through SSE parsing. Pair results are invalidated if
the game-state fingerprints differ. Start with `--quick`, then use repeated
pairs on an otherwise idle machine.

The `viewer-sse` profile alternates `SIT_OPT_VIEWER_SINGLE_SSE_SERIALIZATION`
for `simple-1room` and `simple-25rooms`. Each pair keeps the world input, client
count and other switches fixed. The benchmark checks the worker's frame
sequence, delivery to every client, actual serialization counts and paired
game-state fingerprints. The `viewer.fanout` result includes wall time for
preparing and queuing each broadcast, CPU time spent in the parent thread
during that work, and total parent process CPU during the measured frame
window. Total CPU includes the loopback clients, which parse SSE in that
process. Each connected client reports bytes for its measured SSE frame
events and latency from worker send to SSE parse. A zero-client run reports
worker frames and server-side measurements.

Compare a patch and its base on the same host by passing the candidate's
installed checkout to `--candidate`. The benchmark runs the same profile and
inputs against both checkouts. It alternates their order in each pair. Prepare
the engine snapshot once in each checkout. `--timing throughput` times the full
step with the detailed phase observer disabled. Use that mode to compare older
headless checkouts that lack the internal timing observer. Retain the same Node
version and settings for both variants.

```bash
node scripts/benchmark-ticks.js --profile headless --workload simple-25rooms --candidate ../sit-candidate --timing throughput --output ticks-patch.json
node scripts/benchmark-ticks.js --profile headless --workload simple-25rooms --candidate ../sit-candidate --bundle ../bot/dist/main.js --quick --output ticks-local.json
```

`--bundle` accepts an explicit self-contained JavaScript module that exports
`loop`. A local bot is checked for engine advancement and errors. The built-in
workloads also check expected bot Memory and normalized room state and events.
The JSON contains the local module's byte count and validation status. The
module, bot logs, Memory, world snapshots and absolute paths stay out of JSON.
Result files from different machines serve as context for separate runs.

Benchmark reports record the requested values in `settings.optimizations.requested`
and the effective values in `runs[].optimizations.effective`. External
checkouts have an effective value of `null` because their execution paths are
unknown to the benchmark. Use the [independent switches](./docs/CONFIG.md#optimization-switches)
to compare one change at a time in fresh workers.
The `event-logs` profile alternates the event log switch for the same checkout and
defaults to 1 and 25 rooms. Each phase reports `eventLogRpc` call counts and
`detail.eventLogRpcMs`, the total storage wait per tick. The run reports
`eventLogFallbackTicks` separately. Use the full step durations to assess the
effect on SIT throughput.

```bash
node scripts/benchmark-ticks.js --profile event-logs --runs 5 --warmup 20 --ticks 100 --output ticks-event-logs.json
```

Each phase reports the sample count, time, p50, p95 and TPS. Percentiles use
linear interpolation. TPS is the number of successful samples divided by their
total elapsed time in seconds. First-tick, warmup and measured samples have
separate distributions. Summaries show spread between successful runs, and
paired comparisons show absolute and relative effects. The Viewer profile times
frame IPC, SSE send and receipt, and end-to-end frame delivery through parsing.
Browser rendering and whole-process CPU/RSS are outside these measurements.
The suite profile also reports throughput including worker startup and cleanup.

Progress goes to stderr. JSON goes to stdout or to the new `--output` file. An
invalid result, errored worker or timeout exits with code 1. Ctrl+C cancels the
active workers, removes their temporary data, writes available results and exits
with code 130. Incomplete runs retain their last checkpoint when available and
are excluded from the comparison. See `--help` for run size and timeout options.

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

## Stable releases and Trusted Publishing

Publishing a stable GitHub Release starts [publish.yml](./.github/workflows/publish.yml).
This publishes to npm with the `latest` tag. Obtain release approval before
publishing the GitHub Release. Drafts, prereleases and pull requests cannot
publish. The manual workflow only verifies a tag.

### One-time owner setup

1. Make the workflow available on the default branch and in the commit to
   release. In GitHub create the `npm` environment, restrict deployments to
   release tags and configure reviewers as appropriate.
2. In the npm settings for `screeps-integration-tests`, add a
   [GitHub Actions trusted publisher](https://docs.npmjs.com/trusted-publishers/).
   Use owner `kvi05`, repository `screeps-integration-tests`, filename
   `publish.yml` and environment `npm`. Enable direct `npm publish`.
   The workflow needs no npm token or permission to manage dist-tags.
3. Keep the GitHub-hosted runner and Node 24. npm requires Node ≥22.14.0
   and npm ≥11.5.1 for OIDC. Only the publish job requests `id-token: write`.
   A successful dry run cannot confirm the trust binding.

### Verify and publish

1. Follow [release preparation](./.agents/skills/sit-release/SKILL.md).
   Tag the reviewed commit with `vMAJOR.MINOR.PATCH`. Check the latest
   push or manually dispatched [CI](./.github/workflows/ci.yml) for that
   exact commit. If needed, run CI on the tag with
   `gh workflow run ci.yml --ref vVERSION` and wait for success.
2. To check a tag before publishing, run
   `gh workflow run publish.yml --ref main -f tag=vVERSION`. The workflow
   resolves the tag to a commit and checks CI, both manifests and the dated
   changelog section. It packs the committed files once, verifies SHA-512,
   installs the archive in an empty project and checks the Viewer, CLI version
   and bundled demo. For an unpublished version it also runs
   `npm publish --dry-run` against that archive.
3. Once authorized, publish the stable GitHub Release for that tag. This starts
   a new run with its own verification. Review its SHA and integrity in the
   run summary. The publish job downloads that run's verified archive, checks
   the release, tag, CI, checksum and registry again, then publishes those bytes.
4. On the first authorized release confirm OIDC in the publish log and compare
   `npm view screeps-integration-tests@VERSION dist.integrity` with
   `integrity.txt` in the workflow artifact. Verify
   `npm view screeps-integration-tests dist-tags.latest` equals `VERSION`.
   Use `--registry=https://registry.npmjs.org/` for both commands.

### Recover a partial release

Check the GitHub Release, tag SHA and npm metadata before retrying. If npm
already has identical bytes, the release run checks `latest` and skips
publication. A digest mismatch fails either type of run. A manual verification
can check an older npm version after `latest` advances. If `latest` disagrees
with the intended release, review the dist-tag with the package owner.
Never move a public Git tag or overwrite a version.
If npm lacks the version, fix the failing check or trust binding, then rerun
the failed job in the original release run while its artifact is available.
If the artifact expired, repeat verification and compare the new digest with
the recorded digest before approval.

Older releases such as `v3.1.0` predate this workflow. Manual verification
can inspect an old tag from the default branch. It cannot retroactively
trigger a publication. Use a separately authorized recovery for that exact
tag or prepare a new release containing the workflow.

## License

By contributing to this project, you agree that your contributions will be licensed under the [MIT License](./LICENSE).

## Issue reporting

Found a bug or have a feature request? Please open an issue with a clear description, steps to reproduce (for bugs), and the expected vs. actual behavior.
