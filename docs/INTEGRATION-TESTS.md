# Integration Tests — Architecture Guide

This document describes the **architecture and internal mechanisms** of the framework from
a contributor's perspective. This is not a tutorial — practical guides are in
neighboring files:

- [README.md](../README.md) — documentation navigation
- [GETTING-STARTED.md](./GETTING-STARTED.md) — installation, running, first scenario
- [API-REFERENCE.md](./API-REFERENCE.md) — full public API reference
- [FIXTURES-GUIDE.md](./FIXTURES-GUIDE.md) — room fixtures, memory fixtures, overrides
- [EXAMPLES.md](./EXAMPLES.md) — reference scenarios and patterns
- [MULTI-ROOM-GUIDE.md](./MULTI-ROOM-GUIDE.md) — multiple rooms and bots

## Table of Contents

1. [Architecture: layers and responsibilities](#1-architecture-layers-and-responsibilities)
2. [Scenario lifecycle](#2-scenario-lifecycle)
3. [Runtime: multi-room + multi-bot](#3-runtime-multi-room--multi-bot)
4. [Stop condition (until)](#4-stop-condition-until)
5. [Process isolation and data transfer](#5-process-isolation-and-data-transfer)
6. [Profiling](#6-profiling)
7. [File structure](#7-file-structure)
8. [Best practices](#8-best-practices)
9. [Extending the framework](#9-extending-the-framework)

## 1. Architecture: layers and responsibilities

```
┌──────────────────────────────────────────────────────────────┐
│  bin/screeps-integration-tests.js                            │
│  CLI runner: flag parsing, worker pool, report               │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  src/runScenario.js (child_process.fork)               │  │
│  │  Worker: prepare server → execute scenario.run         │  │
│  │  ┌──────────────────────────────────────────────────┐  │  │
│  │  │  scenario.run(opts)                              │  │  │
│  │  │  ┌────────────────────────────────────────────┐  │  │  │
│  │  │  │  createWorld(opts)                         │  │  │  │
│  │  │  │  ├─ prepareServer()                        │  │  │  │
│  │  │  │  │   └─ ScreepsServer + rooms + terrain    │  │  │  │
│  │  │  │  ├─ addBots()                              │  │  │  │
│  │  │  │  │   └─ users + code + console handlers    │  │  │  │
│  │  │  │  ├─ materializeRooms()                     │  │  │  │
│  │  │  │  ├─ server.start()                         │  │  │  │
│  │  │  │  └─ initializeBots()                       │  │  │  │
│  │  │  │                                            │  │  │  │
│  │  │  │  world.run() / world.tick(n)               │  │  │  │
│  │  │  │  ├─ doServerTick() + observeAllRooms()     │  │  │  │
│  │  │  │  │   └─ + observeAllBots() (if bots)       │  │  │  │
│  │  │  │  ├─ dispatchEvents() (declarative)         │  │  │  │
│  │  │  │  ├─ onTick callback                        │  │  │  │
│  │  │  │  └─ checkStopCondition() → stop?           │  │  │  │
│  │  │  └────────────────────────────────────────────┘  │  │  │
│  │  │  assert*() → pass/fail                           │  │  │
│  │  └──────────────────────────────────────────────────┘  │  │
│  └────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
```

Seven layers:

<!-- prettier-ignore-start -->

| Layer             | Files                                                                                                                                                                                                          | Responsibility                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Config**        | `lib/config/config.js`, `lib/config/cli.js`                                                                                                                                                                    | Config loading, CLI parsing                                                                                                                            |
| **Runtime**       | `lib/runtime/runtime.js`, `lib/runtime/port.js`, `lib/runtime/testBot.js`, `lib/runtime/cleanup.js`                                                                                                            | Server wrapper, ports, bots, lifecycle                                                                                                                 |
| **Orchestration** | `lib/orchestration/world.js`, `lib/orchestration/worldHelpers.js`, `lib/orchestration/events.js`, `lib/orchestration/finalize.js`, `lib/orchestration/resolveDefaults.js`, `lib/orchestration/worldReports.js` | `createWorld`, pipeline, imperative DB/bot helpers, event registry, report finalisation, default-resolution helpers, cross-world world-report registry |
| **Builders**      | `lib/builders/spec.js`, `lib/builders/materialize.js`, `lib/builders/memory.js`                                                                                                                                | Spec constructors and DB materialisation                                                                                                               |
| **Observers**     | `lib/observers/eventLog.js`, `lib/observers/metrics.js`, `lib/observers/ownership.js`, `lib/observers/predicate.js`                                                                                            | Stateless DB readers                                                                                                                                   |
| **Assertions**    | `lib/assertions/assertions.js`, `lib/assertions/metricAssertions.js`, `lib/assertions/metricRegression.js`                                                                                                     | Bot behaviour assertions                                                                                                                               |
| **Fixtures**      | `lib/fixtures/roomFixture.js`                                                                                                                                                                                  | Room fixture registry                                                                                                                                  |

<!-- prettier-ignore-stop -->

**Key separations within layers:**

- **Builders:** `spec.js` provides pure constructors. `materialize.js` writes initial room objects
  through the storage adapter. Default userId resolution is an
  orchestration concern (`orchestration/resolveDefaults.js`), not a spec concern.
- **Observers:** stateless DB readers — `eventLog.js`, `metrics.js`, `predicate.js`, `ownership.js`.
  They only read and return data, never mutate state.
- **Metrics:** a mini-pipeline inside assertions — observer (`observers/metrics.js`) collects raw
  data → recorder (`metricsReport.js`) writes samples to `report.metrics` → the same module
  provides query, aggregation, and CSV export → `metricAssertions.js` for assertions →
  `metricRegression.js` for baseline comparison.

### Dependency checks

`npm test` includes [the architecture suite](../tests/architecture.test.js).
Use this command to run the suite on its own.

```bash
npm test -- --runInBand tests/architecture.test.js
```

The check starts at every `.js` file in `src/lib/` and follows local CommonJS
dependencies through shared helpers. It reports cycles and paths into `bin/`,
`src/tools/`, `src/public/` or the root facade `src/index.js`. Each arrow starts
at the importing file, line and column. Adapters can import the library.
The seven layers have no fixed ordering relative to one another.

The suite parses source without running it or starting a server. It follows direct
`require()` calls anywhere in the file, including inside functions, with a string
literal or a template without substitutions. It resolves relative paths, directory
indexes and package self-references through `package.json` exports. A missing
local target fails the check. Comments, JSDoc, example strings and locally
shadowed `require` functions create no edges.

The graph covers JavaScript sources in `src/` and `bin/`, excluding the Vite client,
build output, caches and dependencies. Review computed paths, aliases of `require`
and other loaders manually. For example, the check cannot infer the file loaded by
`require(filePath)` in the fixture registry.

### Optimization settings

Config resolves independent boolean settings at launch and passes them through
the CLI to headless and Viewer workers. Each world inherits run settings, with
explicit world options taking precedence. Direct library callers can supply
partial options. See [CONFIG.md](./CONFIG.md#optimization-switches) for names
and precedence.

The runtime adapter supplies the five engine settings to each server instance
as `sitEngineEnvironment`. The selected launcher passes them to its engine
children before their modules load. Each CLI worker receives the resolved
settings in its environment and its first IPC message. The runtime adapter
receives the world's resolved options explicitly. The
[engine installation](../src/lib/runtime/engineInstallation.js)
checks the resolved package versions and entry points before loading the
engine. CLI preflight and direct library startup synchronously apply and verify
the versioned patches. `npm run setup` applies them after `npm ci` completes.
The manifest records clean file fingerprints and the expected patched
fingerprints. Startup rejects partial or incompatible sets.
See [engine installation](../CONTRIBUTING.md#engine-installation) for updates.
Benchmark results distinguish requested and effective settings.

With `engineRoomGuard`, the runner shares one pending `ACCESSIBLE_ROOMS`
read and timestamps the cache on successful completion. Preserve the vendor
TTL condition. Missing values and failures do not populate the cache; a valid
empty list does. The runtime must avoid retaining a grid built from a missing
value. Keep `ACTIVE_ROOMS` activation independent and preserve the vendor
path when the switch is off.

Storage and its clients check `engineRpcV8` during connection setup with a
JSON control exchange. The main client uses the mockup instance options,
and the child roles use the environment supplied by that instance. Application
frames retain the same four-byte length header. V8 mode normalizes payloads to
their JSON value semantics before encoding. Reconnects reuse the connection's
settings and restore regular pub/sub subscriptions. Closing a connection
rejects pending requests. The runner backs off and retries its queue loop
after a failed fetch or acknowledgement. Runtime disposal cancels reconnects
for that server.
Codec errors from the child roles reach the engine watch so the next guarded
operation rejects with the role and codec diagnostic.

When `engineInProcess` is enabled, the server facade owns one child and one
loopback storage client per world. Startup, ticks and accessible-room updates
use IPC. The child initializes storage and loads mods once, then starts the
main, runner and processor roles. Runner and processor stages call the same
vendor routines directly in user and room order. The mockup tick still owns
the barriers, both commits, the global stage, game time and notifications.
Direct storage calls copy arguments, results and pub/sub messages using the
JSON value rules. The worker's storage socket still negotiates JSON or V8.

The child owns the native PathFinder, isolates, storage subscriptions and
timers until exit. Startup rollback closes the worker's connection, joins
the child and removes its cache. A failed stage command or child exit rejects
pending work. If finalization also fails, `world.run()` reports the original
tick error. The upstream processor still logs and skips room simulation
errors handled within its per-room processing function.

### Tool and storage interfaces

`src/runScenario.js` installs a worker-scoped `TickInterceptor` through
`orchestration/tickHooks.js`. An explicit `opts.tickInterceptor` takes precedence.
The world invokes the hooks for tick control and observation. The Viewer adapter
handles IPC, REST and SSE outside the tick loop. See [run modes](./RUN-MODES.md).

The development benchmark can bind a synchronous `TickTimingsObserver` via
the internal `createWorldWithTimings` entry point. A completed step emits elapsed
engine, observation, report finalization and optional `afterTick` durations.
Skipped and thrown steps emit no sample. Normal world creation leaves the
timing observer unset. The benchmark owns samples and aggregation.

Only `--viewer` loads `src/tools/viewer/runViewerMode.js`. The CLI supplies discovery,
worker launch and process-tree termination. Each session binds `workerMessages.js`
to its own HTTP server, snapshot directory and Memory history. `scenarioRunner.js`
owns the queue, frame delivery and filtering of late results from stopped jobs.

When `viewerSharedObjectRead` is enabled, the Viewer `afterTick` hook reads
`rooms.objects.find({})` once, after the user's `onTick` callback. It passes
the documents to display-frame collection and uses the same full documents for
the raw rewind snapshot. `collectSnapshot(adapter, roomStatus, report, tickNum, opts)` accepts
optional `opts.roomObjects`; if omitted it reads from the adapter itself, and
an explicitly supplied empty array is still treated as supplied. A failed
shared read logs once, skips frame and rewind capture for that tick, and lets
the live session continue. With a successful read, errors from frame building
and rewind recording remain isolated. When the switch is disabled, both paths
retain their separate reads. The switch defaults to `false`.

When `viewerSingleSseSerialization` is enabled, the Viewer server lazily
serializes the latest live frame into one complete SSE event string on first
client delivery and reuses it for current and later/reconnecting clients. It
skips serialization with no clients and clears the cached event on
`broadcastStart` and HTTP server close. After `broadcastEnd`, the last frame
remains available for replay until the next `broadcastStart`. The switch
defaults to `false`, preserves frame payload and worker IPC, and keeps event
order. The raw frame is retained until first serialization, then the encoded
event and tick metadata are retained for reuse. Each client uses HTTP
response buffering and handles its own write failures.

`runtime/storageAdapter.js` exposes the mock server's storage and world operations.
For snapshot launches, `orchestration/readSnapshot.js` reads and checks the input
for both `createWorld` and the public snapshot helper. After initial setup,
`restoreState.js` restores the saved state and remaps bot ownership.

### Constants

`src/constants/screepsConstants.js` contains Screeps game constants
(`STRUCTURE_*`, body parts, `RESOURCE_ENERGY`, `FIND_*`, error codes, etc.).
Used by spec constructors, assertions, and metrics to avoid depending on
the mockup server's global environment.

## 2. Scenario lifecycle

```
1. createWorld(opts) → initializeWorld
   ├─ prepareServer()            ← ScreepsServer + rooms + terrain
   ├─ addBots()                  ← users + code + memory + console
   ├─ buildCanonicalRoom()       ← spec + fixture + overrides
   ├─ materializeRoom per room   ← controller / sources / structures / creeps / hostiles
   ├─ server.start()
   ├─ setBotMemory per bot       ← memory fixture (per username)
   ├─ install console handlers   ← per bot
   ├─ restore snapshot if supplied, remapping owners
   └─ bind world methods and register the report

2. world.run() / world.tick(n)
   ├─ for each tick:
   │   ├─ beforeTick hook and pre-tick ownership snapshot
   │   ├─ server.tick()
   │   ├─ observe rooms:
   │   │   ├─ individually: per room, process its event log, owners, sampled metrics and RCL
   │   │   └─ with batchRoomObservations: process event logs, then share one read
   │   │      for owners, sampled room metrics and intermediate RCL
   │   ├─ for each bot (if metrics.bots):
   │   │   └─ collectBotMetrics → sampleBotMetrics → report.metrics.bots
   │   ├─ events (declarative spawns)
   │   ├─ onTick callback
   │   ├─ afterTick hook
   │   ├─ predicate check and report finalisation → shouldStop?
   │   └─ break if shouldStop

3. finalize()
   ├─ finalMemory per bot
   ├─ finalRcl per room
   ├─ profileText / profileCallgrind per bot
   └─ wallClockMs

4. assert*()
5. world.dispose()               ← mandatory in finally
```

`initializeWorld.js` owns the server until the world factory returns. It unwinds
helpers, console listeners and the runtime in reverse order on failure. After
`server.start()` the active engine watch wraps runtime disposal. A cleanup
error is logged separately. Only successful worlds enter `worldReports.js`.
Their `dispose()` releases resources and freezes the tick count even if cleanup fails.

### Tick semantics

Both loops call the same step from `worldTick.js`. It returns true to stop
the current loop. A stop in `beforeTick` skips advancement and observation.
Otherwise the step records owners before the engine runs, increments
`ticksRun` after success and uses the original tick for events, samples and
hooks. `run()` handles delays, profile export and finalization on exit.
Manual `tick(n)` checks the hard limit on entry and skips throttling.

Ticks are numbered from 0. The bot executes every tick, starting from the first.
Evaluate the stop predicate each tick. The `metrics.every` interval controls
metric samples. Read room event logs after every engine step, before the next
step can overwrite them.

With `batchEventLogs` enabled, the tick observer reads configured room event
logs through the storage adapter's internal `hashGetMany(key, fields)`
capability. It preserves room order and parses each value independently.
Empty room lists skip the read. A failed batch logs a tick warning and falls
back to the existing per-room reads and diagnostics. The next tick can batch
again. The public `world.getEventLog(room)` remains a single-room read.

With `batchRoomObservations` enabled, the tick observer asks the storage
adapter for one post-step room-object read scoped to the configured rooms.
Sampled metric ticks include all room objects. Other ticks include objects
with a `user` field and room controllers. The result is reused for post-step
ownership, sampled room metrics and intermediate RCL. The pre-step ownership
snapshot still runs before the engine step so events from destroyed objects
retain their original attribution. The final RCL is read during finalization,
after tick hooks and user callbacks have had their opportunity to mutate the
world. The switch is independent of `batchEventLogs` and defaults to `false`.
A failed shared observation read rejects the tick after event logs have been
collected and before event dispatch and hooks.

Tick semantics for the profiler are described in §6.

## 3. Runtime: multi-room + multi-bot

The runtime is split into three independent phases:

- `prepareServer({ rooms, cacheDir, optimizations })` — prepares `ScreepsServer`, creates
  rooms and terrain. **Does not create** controllers, bots or spawns. All room
  objects are created later via `materializeRoom`.
- `addBots({ server, bots, distDir, profiling })` — custom implementation
  for adding bots. Creates a user, empty memory, loads code,
  subscribes to console. Does not touch controller/spawn.
- `materializeRoom(server, canonical)` — creates all room objects from
  the canonical specification.

`createRuntime` is a thin facade: prepareServer → addBots → start. Both accept
partial `optimizations` options. The runtime adapter owns child environment
scoping for engine settings.

**Module decomposition:**

- `getFreePort()` → `src/lib/runtime/port.js` — network utility, reusable outside runtime.
- `TestBot` class → `src/lib/runtime/testBot.js` — EventEmitter-based bot with console subscription.
- `waitForProcessExit()` + `createDispose()` → `src/lib/runtime/cleanup.js` — process lifecycle.
- `lib/runtime/runtime.js` now contains only `prepareServer`, `addBots`, `addBot`, `prepareRoom`, `createRuntime`.

### Contract

- `rooms` — array of `RoomSpecInput[]` (name + spec/fixture + overrides);
- `bots` — array of `{ username, rooms, modules?, profiling? }`;
- per-bot profiling: `b.profiling ?? opts.profiling ?? false`.

The optional engine code cache belongs to the driver's runner and is scoped to
one storage connection. It shares pending active-code reads for a user and
retries superseded reads against the current entry. The storage role publishes
invalidation after writes and before sending the RPC reply. The watcher takes
an invalidation callback receiving user IDs or `null` for a full clear, and a
disconnect callback. It returns a disposer and throws when the socket is
already closed. Runtime restart clears all entries and socket closure disposes
the subscription. SIT registers code through the same storage RPCs as later
code updates.

More about multi-room modeling — [MULTI-ROOM-GUIDE.md](./MULTI-ROOM-GUIDE.md).

## 4. Stop condition (until)

```js
until: {
    maxTicks: 20000,
    predicate: async (w) => {
        const mem = await w.readMemory('mainBot');
        return mem.rooms?.W0N1?.controller?.level >= 3;
    },
}
```

The scenario completes when:

- `predicate` returned `true`, **or**
- `ticksRun >= maxTicks`, **or**
- `Memory[until.signal]` is truthy.

> **Important:** `until.maxTicks` is a **hard** limit: it is respected by both `run()` and
> `tick()`. `createWorld({ ticks })` is a **soft** limit, it only affects
> `run()`. If both are set, the test stops on whichever is reached first.

Predicate can be sync or async. If the predicate throws an error — the test
completes with that error.

## 5. Process isolation and data transfer

### Why `console.log` is visible in the scenario

Scenarios run in separate child processes (`child_process.fork` from
`src/runScenario.js`). Their `stdout`/`stderr` is inherited from the parent, so
`console.log` inside `.scenario.js` goes to the common output.

### Parallel execution

`bin/screeps-integration-tests.js` runs scenarios with a concurrency
limit (`--jobs <N>`, default `min(4, os.cpus().length)`). Each world gets
its own storage port. The default mockup probes a free port, while the
dedicated engine child binds an ephemeral port directly.

### Ways to transfer data

| Task                      | Method                                             |
| ------------------------- | -------------------------------------------------- |
| Bot error logs            | `report.errors`                                    |
| All bot logs              | `logLevel: 'all'` → `report.logs`                  |
| Final state               | `report.finalMemory[username]`                     |
| Tick-based data           | `onTick` + closure → `report.*`                    |
| Snapshot at specific tick | `world.readMemory(username)` in `onTick`           |
| DB object state           | `world.server.common.storage.db` + closure         |
| Profiler                  | `report.profileText` and `report.profileCallgrind` |
| Event log                 | `report.events`                                    |

### Cache isolation

Each scenario runs in an isolated cache directory:

```
<cacheBase>/w-<timestamp>-<pid>
```

Example: `.cache/w-1700000000000-12345/`. This allows running scenarios
in parallel and avoids conflicts.

After a scenario completes, `world.dispose()` stops the server child processes,
waits for them to finish, and removes the cache directory. On timeout,
`bin/screeps-integration-tests.js` kills the entire process tree via
`tree-kill`.

`pruneCache` is an internal function, not exported to the public API.
Called automatically when CLI starts. It cleans up the `cacheDir` (default `./.cache`),
keeping the last `cacheKeep` directories (default 5).

## 6. Profiling

`profiling: true` enables `screeps-profiler` via `lib/runtime/loadBot.js`. Data
goes into separate report fields:

- `report.profileText[username]` — profiler text output;
- `report.profileCallgrind[username]` — callgrind data.

For profiling to work, **the user's bot must install
`screeps-profiler` as a peer dependency** and wrap its `loop` via
`profiler.wrap()`:

```js
const profiler = require('screeps-profiler');
profiler.enable();
module.exports.loop = profiler.wrap(function () {
  // bot code
});
```

The framework only injects the necessary wrappers; if the package is not installed in
the bot's `dist/`, profiling will not work.

### CLI mode

```bash
npm run test:integration -- --profiling
```

When launching with the `--profiling` flag, CLI saves `report.profileCallgrind`
locally:

```
<profilesDir>/<scenario>-<username>-<timestamp>.callgrind
```

Open `.callgrind` with KCachegrind or a similar tool.

### Profiler tick semantics

- **Tick 0** — init;
- **Tick 1** — arm, bot starts executing;
- **Tick 2**+ — working measurements;
- **Final tick** — extra tick for final data collection.

See also [screeps-profiler](https://github.com/screepers/screeps-profiler).

### Framework timing benchmark

Use the [tick benchmark](../CONTRIBUTING.md#tick-performance-benchmark) to
measure wall-clock time for the server and framework in fresh workers. Its
direct engine profile reuses `initializeWorld` to build the same world as the
full SIT profile. The latter advances via `world.tick()`. Detailed SIT mode
times ownership reads before `server.tick()`, room and bot observations after
it, finalization and `afterTick` separately. The Viewer adapter measures
delivery through the worker IPC and the loopback HTTP server. Validation and
temporary resource cleanup take place outside the measured tick samples.

## 7. File structure

```
screeps-integration-tests/
├── bin/
│   └── screeps-integration-tests.js   # CLI runner
├── src/
│   ├── index.js                       # Public API (createWorld, spec)
│   ├── public/                        # Sub-path exports
│   │   ├── assertions.js              #   screeps-integration-tests/assertions
│   │   ├── constants.js               #   screeps-integration-tests/constants
│   │   ├── events.js                  #   screeps-integration-tests/events
│   │   ├── memory-fixtures.js         #   screeps-integration-tests/memory-fixtures
│   │   ├── metric-assertions.js       #   screeps-integration-tests/metric-assertions
│   │   ├── metrics.js                 #   screeps-integration-tests/metrics (MetricsReport + MetricsRegression)
│   │   ├── room-fixtures.js           #   screeps-integration-tests/room-fixtures
│   │   ├── snapshot.js                #   screeps-integration-tests/snapshot
│   │   └── worldHelpers.js            #   screeps-integration-tests/world-helpers
│   ├── runScenario.js                 # Worker entry (fork target)
│   ├── constants/
│   │   └── screepsConstants.js        # Game constants for spec/assert/metric
│   ├── lib/
│   │   ├── types.js                   # Centralised JSDoc typedefs
│   │   ├── config/
│   │   │   ├── config.js              # Config loader
│   │   │   └── cli.js                 # CLI argument parser
│   │   ├── runtime/
│   │   │   ├── runtime.js             # ScreepsServer wrapper (prepareServer, addBots)
│   │   │   ├── port.js                # Free TCP port allocation
│   │   │   ├── testBot.js             # TestBot class (EventEmitter)
│   │   │   ├── cleanup.js             # pruneCache + waitForProcessExit + createDispose
│   │   │   ├── console.js             # Console capture
│   │   │   ├── loadBot.js             # Bot module loader + profiling inject
│   │   │   ├── profile.js             # saveCallgrind + exportProfiles
│   │   │   └── storageAdapter.js      # DB facade over screeps-server-mockup
│   │   ├── orchestration/
│   │   │   ├── initializeWorld.js     # startup and rollback
│   │   │   ├── worldTick.js           # shared step and observation order
│   │   │   ├── world.js               # createWorld — orchestration lifecycle
│   │   │   ├── worldHelpers.js        # Imperative helpers (find, structures, controller, creeps, bots)
│   │   │   ├── events.js              # Event registry (createEventRegistry, dispatchEvents)
│   │   │   ├── finalize.js            # Report finalisation (finalizeReport)
│   │   │   ├── tickHooks.js           # Worker-scoped tick interceptor
│   │   │   ├── worldReports.js        # Per-scenario totals
│   │   │   ├── readSnapshot.js        # Snapshot input
│   │   │   ├── restoreState.js        # Restore world and ownership
│   │   │   └── resolveDefaults.js     # Pure helpers for default userId/bot resolution
│   │   ├── assertions/
│   │   │   ├── assertions.js          # Bot behaviour assertions
│   │   │   ├── metricAssertions.js    # Metrics assertions
│   │   │   ├── metricsReport.js       # Metrics recorder + query + CSV export
│   │   │   └── metricRegression.js    # Current vs baseline comparison
│   │   ├── builders/
│   │   │   ├── index.js               # Re-export surface
│   │   │   ├── spec.js                # Spec constructors
│   │   │   ├── materialize.js         # DB-aware layer (DRY: materializeMany)
│   │   │   └── memory.js              # Memory fixture load/save/merge
│   │   ├── fixtures/
│   │   │   └── roomFixture.js         # Room fixture registry
│   │   └── observers/
│   │       ├── eventLog.js            # Event log reader + filters
│   │       ├── metrics.js             # Room metrics collector
│   │       ├── ownership.js           # Owner snapshotting
│   │       └── predicate.js           # Stop condition (checkStopCondition)
│   └── tools/                         # CLI tools
│       ├── viewer/                    # Scenario runner, server, client and built UI
│       ├── capture-fixture.js
│       └── clean-cache.js
├── tests/                             # Unit tests of the framework (Jest)
│   ├── assertions.test.js
│   ├── buildCanonicalRoom.test.js
│   ├── config.test.js
│   ├── memory.test.js
│   ├── metricAssertions.test.js
│   ├── metricRegression.test.js
│   ├── metricsReport.test.js
│   ├── roomFixture.test.js
│   ├── spec.test.js
│   ├── world.test.js
│   ├── worldHelpers.test.js
│   └── …
├── examples/                          # Self-test examples
│   ├── screeps-integration.config.js
│   ├── mock-bot/
│   │   └── dist/
│   │       └── main.js
│   ├── scenarios/
│   │   ├── _template.js
│   │   ├── smoke-empty.scenario.js
│   │   ├── metrics-multi-room.scenario.js
│   │   ├── world-lifecycle.scenario.js
│   │   └── …
│   └── fixtures/
│       └── …
├── package.json
└── jest.config.js
```

## 8. Best practices

1. **Idempotence.** Each scenario should work independently of the run order.

2. **Fixtures.** Don't run 10,000 ticks if you need to test an already
   developed colony. Create a room fixture + memory fixture and start the test
   from a ready state.

3. **Naming convention.** `<area>-<subject>.scenario.js`. Example names
   (not necessarily existing scenarios):
   - `defense-invader-rcl3`
   - `logistics-refill`
   - `regression-issue-42`

4. **Negative tests.** Test not only positive scenarios but also
   negative ones — make sure the framework correctly catches errors.

5. **Event log > Memory.** Event log shows what **actually** happened.
   Memory shows what the bot **thinks** happened.

6. **Predicate > hard ticks.** If the scenario goal is to reach a state,
   add `until: { predicate }` in addition to `until.maxTicks`. Don't confuse
   `until.maxTicks` (hard limit for `run()` and `tick()`) with
   `createWorld({ ticks })` (soft limit for `run()` only).

7. **Use `createWorld()`, not the low-level runtime.** The high-level
   API simplifies most tasks. Details — in
   [API-REFERENCE.md](./API-REFERENCE.md).

## 9. Extending the framework

| Task                      | Guide                                                                            |
| ------------------------- | -------------------------------------------------------------------------------- |
| Add a new scenario        | [GETTING-STARTED.md](./GETTING-STARTED.md#writing-a-scenario)                    |
| Add a new assertion       | [CONTRIBUTING.md](../CONTRIBUTING.md#new-assertion)                              |
| Add a new metric          | [CONTRIBUTING.md](../CONTRIBUTING.md#new-metric)                                 |
| Add a new sub-path export | [CONTRIBUTING.md](../CONTRIBUTING.md#sub-path-exports-trickle-down-pattern)      |
| Add a new room fixture    | [FIXTURES-GUIDE.md](./FIXTURES-GUIDE.md#2-room-fixtures)                         |
| Update a memory fixture   | [FIXTURES-GUIDE.md](./FIXTURES-GUIDE.md#5-creating-or-updating-a-memory-fixture) |
