---
name: sit-runtime
description: Maintain the Screeps mock server runtime, native startup, ports, storage adapter, bot loading, engine health and process cleanup. Use when diagnosing hangs or isolation failures.
---

# SIT Runtime

Start in [runtime.js](../../../src/lib/runtime/runtime.js) and read the
[runtime guide](../../../docs/INTEGRATION-TESTS.md). Trace the last successful
startup phase before changing retry, timeout or teardown behavior.

## Own the server lifecycle

- Keep the mock server import lazy. Run `ensureEngineSnapshotCompat` before engine
  startup, both at CLI preflight and for direct library callers. Preserve stamp
  checks and locking across workers. Distinguish a missing native binding from
  a failed snapshot generator. Keep the underlying cause on setup errors.
- Verify the installed role resolutions and versioned files before loading the
  engine. Keep `engineManifest.json` aligned with the exact dependency pins.
  Startup applies patches under a lock and rolls back caught failures. Setup
  applies them after `npm ci`. Reject partial installations and direct users
  to reinstall with scripts enabled. Snapshot compatibility includes the driver
  bundle hash.
- For dependency or patch changes, follow the
  [engine installation procedure](../../../CONTRIBUTING.md#engine-installation).
  Preserve the legacy path for every disabled switch.
- `prepareServer` resets storage and prepares rooms and adjacency. On reset
  failure release the candidate watch and server. Retry within the existing
  bound with a fresh automatic port. A caller-supplied port gets one attempt.
- Use [storageAdapter.js](../../../src/lib/runtime/storageAdapter.js) for storage,
  pubsub and world operations. Extend this facade for new vendor interactions.
  The internal `hashGetMany(key, fields)` delegates to `hmget` and returns
  values in field order. Test the adapter boundary and rejected RPCs.
  For `batchRoomObservations`, expose a room-object read that takes the
  configured room names and an `includeAllObjects` boolean and returns a
  `Map` keyed by room. Include all room objects for sampled metric ticks. For
  other ticks, include only objects with a `user` field and room controllers. Keep
  the room scope explicit and preserve rejected RPC errors for orchestration.
  `addBots` owns users, code and console subscriptions. Initial structures and
  controllers belong to materialization.
  Active code writes through storage invalidate enabled driver caches before
  the RPC reply. Code publishers supply a higher timestamp for isolate
  replacement. Each runner caches code and pending reads per user for its
  storage connection. Use the existing runtime restart to clear entries and
  clean up listeners on connection close. Keep Memory, segments and console
  commands on their per-tick reads.
  Preserve the driver error marker when flattening pubsub console messages so
  report and Viewer classifiers retain error severity.
- Follow `attachEngineWatch` through activation after `server.start()` and
  `engineWatch.race` during ticks and profile export. Surface engine death
  promptly. Preserve the distinction between an engine crash, a restartable
  storage error and intentional shutdown. Stop monitoring before teardown.
- Track ownership of each listener, timer, child and cache directory. Clean up
  partially acquired resources when initialization throws before handoff.
  Check `orchestration/initializeWorld.js` for rollback after `prepareServer`.
  Keep another world's processes and files intact.

- Pass the five engine switches to each server instance as
  `sitEngineEnvironment`. The versioned mockup patch merges them into each
  child's environment in `startProcess`, including restarts. The dedicated
  engine session forwards the same settings to its child. Read the instance
  options in main-role patches and preserve the parent environment.
- For `engineRpcV8`, negotiate over JSON before using the configured frame
  codec. Bind the main client to the instance port and settings. Carry the
  role in codec errors, preserve JSON value semantics, reject pending requests
  on close, and renegotiate with the same settings on reconnect. Disposal must
  close the owned main connection and cancel its retry timer. The runner must
  retry its queue loop after a failed fetch or acknowledgement during reconnect.
- For `engineInProcess`, keep the worker-side storage client separate for
  every world. Load storage, mods and all engine roles once in the dedicated
  child. Reuse the mockup main tick with direct runner and processor stages.
  Keep JSON-compatible copies at the Loki boundary and preserve code-cache
  invalidation and the independently selected worker-side RPC codec. The
  child owns its listener and native state until exit. Startup and tick
  command failures must reach the scenario, and disposal joins the child.

- For `engineRoomGuard`, share the runner's pending `ACCESSIBLE_ROOMS` read.
  Timestamp successful completion and preserve the vendor TTL condition. Do not
  cache missing values or failed reads. A valid `[]` is cacheable. Do not retain
  a grid built from a missing value or change `ACTIVE_ROOMS` activation.

## Verify by failure mode

From the repository root run `npm test -- --runInBand tests/prepareServerRetry.test.js tests/engineWatch.test.js tests/cleanup.test.js`.
Use `tests/engineSnapshot.test.js` for compatibility changes and `tests/storageAdapter.test.js`
for storage contracts. Run `npm run test:integration -- --only runtime-isolation`
to verify independence with real servers. Update [setup guidance](../../../docs/GETTING-STARTED.md)
when prerequisites or actionable errors change.

For timing changes, use the [tick benchmark](../../../CONTRIBUTING.md#tick-performance-benchmark).
Its direct-engine path uses `initializeWorld` with the same room and bot inputs
as the SIT path. Preserve the engine crash guard and time setup and disposal
separately from ticks. Verify identical active rooms, game time and final bot Memory.
For active-code changes, run the `runtime-code-change` scenario and the
`code-cache` benchmark profile. Check cold, warm and post-update reads and
compare full tick time only for paired runs with matching state.
For RPC codec changes, run `tests/engineRpcV8.test.js`, the `runtime-rpc-storage`
scenario in both modes and the `engine-rpc` benchmark profile. Check `runtime-isolation`
and `snapshot-flow` with V8 enabled as well.
For the combined engine process, run `tests/engineSession.test.js`,
`runtime-in-process`, `snapshot-flow`, `runtime-isolation`, `world-lifecycle`
and `world-control-flow` with the switch enabled. Verify Viewer stop and
restart with a live worker, then use the `engine-in-process` benchmark
profile for paired ticks and suite throughput.
For room-guard changes, run `tests/engineRoomGuard.test.js`, the
`runtime-room-guard` scenario and the `room-guard` benchmark profile.
Check cold loads, TTL expiry, retries, map exits, snapshot restore and
sequential worlds. Run `room-exits` with the switch off and on.
