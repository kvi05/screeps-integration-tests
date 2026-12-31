# Working on screeps-integration-tests

Read [CONTRIBUTING.md](./CONTRIBUTING.md) and the relevant section of the
[architecture guide](./docs/INTEGRATION-TESTS.md) before changing a contract.
Check the implementation and its tests when a guide disagrees with behavior.
Use [ROADMAP.md](./ROADMAP.md) for priorities. Version project agent instructions,
skills, configuration and shared project memory with the code. Review them for
private data before staging. Keep credentials, personal notes and the local
backlog out of Git. Exclude agent files from the npm package.

## Keep dependencies pointing inward

- Give each behavior one owner. Before adding a cross-layer call, define the
  smallest interface its caller needs. Use a function, callback or object with
  documented inputs, return values, errors and cleanup. Put shared JSDoc types
  in `src/lib/types.js` and local types beside their owner.
- Implement external interfaces in adapters and wire them at the entry point
  or factory that owns their lifetime. Pass dependencies explicitly. Avoid
  circular imports, hidden mutable state and imports from `bin/`, `src/tools/`
  or `src/public/` inside `src/lib/`. Keep the root facade `src/index.js` out
  of the library, including package self-imports. Run the
  [dependency checks](./docs/INTEGRATION-TESTS.md#dependency-checks) and inspect
  computed paths manually. Test callers with a small fake and test the real
  adapter at its boundary.
- Use CommonJS with `'use strict';` on Node. The separate Vite client uses ESM.
  Keep `src/index.js` and `src/public/*.js` thin. For a public subpath, match
  the implementation, documented re-export and `package.json` exports map.
  Consumer examples must import the published package paths.

## Where changes belong

| Owner                                             | Responsibility and boundary                                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/config`                                  | Parse CLI input and resolve config, paths and defaults once. Pass resolved values to consumers.                                       |
| `src/lib/builders` and `fixtures`                 | Keep `spec.*` pure. Register and compose fixtures as data. Materialize initial objects through the adapter.                           |
| `src/lib/runtime`                                 | Own server, ports, bot code, engine compatibility and process cleanup. Use `StorageAdapter` for mock server access.                   |
| `src/lib/orchestration`                           | Coordinate `createWorld`, defaults, ticks, events, stop conditions, restore and reports. Expose tool hooks through `TickInterceptor`. |
| `src/lib/observers`                               | Read game state and return observations. Keep report accumulation separate from game state mutations.                                 |
| `src/lib/assertions`                              | Query and compare reports, metrics and baselines without starting a server.                                                           |
| `bin/`, `src/runScenario.js`, `src/tools/viewer/` | Wire CLI, workers and Viewer adapters. Keep IPC, HTTP, SSE and rendering outside the world loop.                                      |

Preserve scenario isolation. Export async `run(opts)` and always dispose each
world in `finally`. Until handoff, `initializeWorld` owns rollback. Register
only fully initialized worlds. Keep reports per world. Aggregate only scenario counters
across worlds. Load `runViewerMode` only in the Viewer branch. Keep server and Memory history
local to the session. When changing worker or Viewer behavior, check headless runs,
failure, cancellation, restart and late messages as applicable.
Keep iteration and throttling in `world.js`. Both loops use `worldTick.js`
for a single step and record samples against the pre-increment tick.
Read room event logs after the engine step on every tick. When batching is
enabled, preserve room order and retry individual rooms only if the batch fails.
With `batchRoomObservations`, read configured rooms once after collecting event
logs, reusing objects for ownership and RCL on every tick and room metrics on
sampled ticks. Keep the pre-step owner snapshot and finalization RCL read in
their existing phases. A failed room-object read must reject the tick.
In Viewer `afterTick`, `viewerSharedObjectRead` shares one full object read
after the user's `onTick` between display-frame collection and raw rewind
capture. A failed shared Viewer read skips both captures for that tick, logs
once and leaves live execution running. Errors from frame construction and
rewind recording remain independent after a successful read. Keep
`collectSnapshot(adapter, roomStatus, report, tickNum, opts)` independently callable: absent
`opts.roomObjects` means read locally; an empty supplied array is a valid result.
This Viewer switch defaults to `false` and the disabled path keeps separate
reads.
With `viewerSingleSseSerialization` enabled, the Viewer server lazily builds
one complete SSE `frame` event string on the first client delivery for the
latest live frame, then shares it with connected and later/reconnecting
clients. It does no SSE serialization while there are no clients, and clears
the cached event on `broadcastStart` and HTTP server close. Preserve completed
session replay of the last frame until the next `broadcastStart`. Keep the
existing frame payload, worker IPC and event order. Handle response write
failures per client and use the existing HTTP response buffering. The switch
defaults to `false` and resolves independently from
`viewerSharedObjectRead`.

Use the [tick benchmark](./CONTRIBUTING.md#tick-performance-benchmark) for
performance changes in the engine, world loop and Viewer. Keep timing optional,
run paired variants in fresh workers with fixed inputs, and share results only
after checking game state. Keep local bundles, snapshots and Memory out of
benchmark artifacts.
Resolve optimization switches at launch and pass them explicitly across
worker and runtime boundaries. Check requested and effective settings separately
in benchmark results. See [configuration](./docs/CONFIG.md#optimization-switches).

Keep engine package versions pinned and update the clean fingerprints in
`src/lib/runtime/engineManifest.json` with dependency changes. Version patches
with their origin, license, unique contexts and expected output hashes. Install
with scripts enabled and verify both checkout and packed installations. See
[engine installation](./CONTRIBUTING.md#engine-installation). Preserve independent
disabled paths and include the driver bundle hash in snapshot compatibility.

With `engineCodeCache`, the runner owns active-code entries and pending loads per
user per storage connection. Invalidate writes at storage before acknowledging
them, discard superseded reads, clear entries on runtime restart and release
subscriptions on connection close. The disabled path reads `users.code` every
tick. Preserve the driver's timestamp, Memory, segments and console handling.

With `engineRpcV8`, use a JSON codec check at each connection before sending
application frames. Main uses the instance setting and child roles use the
forwarded environment. Keep the four-byte frame length and JSON value
semantics in both modes. Surface mismatches with the role, reuse the settings
on reconnect, and cancel the main client's reconnect when disposing its server.

With `engineInProcess`, one dedicated child per world owns the main stage,
runner, processor, storage, mods and native state. The scenario worker uses a
per-world loopback storage client and IPC commands. Direct storage calls copy
arguments, results and pub/sub messages with JSON value semantics. Keep the
mockup's main tick ordering and per-room error handling. Clear activity from
the bundled seed before constructing this world's rooms. Scope switches to
the engine child and keep the worker's RPC codec independently selectable.
Rollback startup and terminate failed or cancelled sessions. Preserve the
original tick error if report finalization also fails.

With `engineRoomGuard`, share one pending `ACCESSIBLE_ROOMS` read per runner.
Timestamp successful completion and retain the vendor TTL condition. Do not
cache missing values or failures. Cache a valid `[]` and avoid retaining a
temporary grid when the value is missing. Keep `ACTIVE_ROOMS` independent
and preserve the disabled path.

## Choose a project skill

Read the skill for the behavior you are changing. Follow a second skill when a
change crosses its interface. Run the commands from the repository root.

- [sit-architecture](./.agents/skills/sit-architecture/SKILL.md) for dependency direction, contract ownership and public exports.
- [sit-runtime](./.agents/skills/sit-runtime/SKILL.md) for mock server startup, storage, ports and process cleanup.
- [sit-builders](./.agents/skills/sit-builders/SKILL.md) for specs, fixtures, initial Memory and materialization.
- [sit-orchestration](./.agents/skills/sit-orchestration/SKILL.md) for world setup, restoration, ticks, events and disposal.
- [sit-observers](./.agents/skills/sit-observers/SKILL.md) for event logs, ownership, samples, predicates and display frames.
- [sit-assertions](./.agents/skills/sit-assertions/SKILL.md) for report queries, assertions, CSV and baseline comparisons.
- [sit-runner](./.agents/skills/sit-runner/SKILL.md) for CLI options, scheduling, worker IPC, cancellation and exit codes.
- [sit-viewer](./.agents/skills/sit-viewer/SKILL.md) for HTTP, SSE, history, playback, React and Canvas.
- [sit-release](./.agents/skills/sit-release/SKILL.md) for release preparation, verification and publication.

Use [the task template](./tasks/_template.md) for shared work in `tasks/`.
Match the four-digit filename prefix to the `T-XXXX` ID. Keep execution and
review sections empty until work or review occurs. The private `backlog/`
stays outside Git.

## Ship the change as a unit

1. Cover the changed contract and a relevant failure case. Use Jest in
   `tests/`, real scenarios in `examples/scenarios/` and Vitest for the client.
2. Update affected docs, runnable examples, JSDoc, this file and relevant
   skills under `.agents/skills/` or `.github/skills/` **in the same change**.
   Check callers on both sides of any changed interface. Do not edit unrelated
   guides or create empty skills.
   - Public API and fixtures → [API](./docs/API-REFERENCE.md), [fixtures](./docs/FIXTURES-GUIDE.md), [examples](./docs/EXAMPLES.md), [multi-room](./docs/MULTI-ROOM-GUIDE.md).
   - CLI, install or scripts → [README](./README.md), [setup](./docs/GETTING-STARTED.md), [config](./docs/CONFIG.md), `src/tools/help.js`.
   - Lifecycle or transport → architecture guide, [run modes](./docs/RUN-MODES.md), [Viewer](./docs/VIEWER.md).
   - User-visible behavior → [Unreleased](./CHANGELOG.md#unreleased), including migration notes for breaking changes.
3. Use Node 24 for development and `npm run setup` for a fresh checkout.
   Run focused tests first, then `npm run check` before shipping. For Viewer
   changes commit the rebuilt `src/tools/viewer/dist/` with the sources.
   Inspect the diff and report any checks that could not run.
4. For a release or publication audit follow [sit-release](./.agents/skills/sit-release/SKILL.md).
   Distinguish preparation from authorization to push tags or publish.
   Publishing a stable GitHub Release triggers npm publication through
   [publish.yml](./.github/workflows/publish.yml). Manual runs only verify a tag.
