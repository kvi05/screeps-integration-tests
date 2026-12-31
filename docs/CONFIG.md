# Configuration

The framework looks for a `screeps-integration.config` file with extensions `.js`, `.json`, `.cjs`, `.mjs` in the current directory. \
The path can be set explicitly: `--config <path>`.

## Setting priority

From lowest to highest:

1. Built-in defaults
2. Config file
3. Environment variables:
   - `BOT_DIST_DIR` → `distDir`
   - `SIT_MEMORY_FIXTURES_DIR` → `memoryFixturesDir` (read by `lib/builders/memory.js`; also set by CLI from config)
   - `SIT_CACHE_DIR` → `cacheDir` (read by `lib/orchestration/world.js` and `src/tools/clean-cache.js`; also set by CLI from config)
   - `SIT_SNAPSHOTS_DIR` → `snapshotsDir` (read by `lib/orchestration/world.js`; set for workers by the CLI from config)
4. CLI arguments
5. Explicit overrides from code

Relative paths are resolved **from the config file's directory**; if there is no config — from `cwd`.

## Schema

```js
module.exports = {
  distDir: './dist', // bot modules; fallback: BOT_DIST_DIR, then ./dist
  scenariosDir: './scenarios', // *.scenario.js
  snapshotsDir: './snapshots', // saved world snapshots (*.json)
  memoryFixturesDir: './fixtures', // *.memory.json
  roomFixturesDir: null, // *.room.js; null = auto-load disabled
  profilesDir: './profiles', // callgrind profiles
  cacheDir: './.cache', // mockup server cache
  cacheKeep: 5, // how many recent caches to keep
  timeout: 30 * 60 * 1000, // timeout per scenario, ms
  jobs: Math.min(4, require('os').cpus().length), // parallel scenarios
  buildCommand: null, // executable shell command; runs only with --build
  require: [], // modules to require before scenarios
  env: {}, // env for worker processes
  optimizations: { batchEventLogs: true }, // optional per-key overrides
  viewer: false, // always run in UI mode (--viewer flag)
  viewerPort: null, // fixed port for the viewer UI server; null = auto-pick a free port
  viewerOptions: {
    // fine-tuning for viewer mode (partial override ok)
    paused: false, // start paused
    speed: 1000, // ticks/second (1000 = realtime)
    keyframeInterval: 100, // full Memory snapshot every N ticks
    replayBuffer: 3000, // max frames/ticks in ring buffers
  },
};
```

> `keyframeInterval` - _(Most likely there will be no need to change it)_ How often (in ticks) a **full** bot Memory snapshot is sent from the worker to the parent process. \
> Between keyframes only the **diff** (JSON Patch — what changed since the previous tick) is transmitted via IPC. The parent stores both in a ring buffer. When the client requests Memory (`GET /api/memory`), the **server** reconstructs the full Memory by finding the nearest keyframe and replaying deltas forward. The client always receives a complete Memory object — it never processes diffs.

### `distDir`

Path to a **flat directory of compiled bot modules**. The framework reads every
`*.js` file from this directory and uploads each one as a separate Screeps
module, exactly as the game loads them.

**No subdirectories** are supported inside `distDir`; the expected layout is:

```
dist/
  main.js
  role.harvester.js
  utils.js
  ...
```

### `buildCommand`

You can insert **your** **executable shell command** here, which will be executed once before run tests scenarios. \
It was designed to run **your** own bot **build scripts**, but you can use it however you like.

Typical values:

- `npm run build`
- `grunt`
- `node build.js`

#### Working directory

`buildCommand` runs from the directory where you run the CLI command, not from
the directory where the config file is located.

If your config file is in a subdirectory, either run the CLI from that
subdirectory or add a directory change to the command:

```js
buildCommand: 'cd ./my-bot && npm run build',
```

Example workflow:

```bash
# buildCommand is set in the config
npx screeps-integration-tests --build
```

> If you already have a ready `dist/` directory, leave `buildCommand` as
> `null` and run the framework without `--build`.

## Optimization switches

Each switch is independent. All default to `false`. Set boolean values in
`optimizations`, or use the corresponding environment variable with the string
`0` (off) or `1` (on). Other environment values are errors.
The runtime passes engine switches to the selected server roles at launch.
The installed engine supports `engineCodeCache`, `engineRpcV8`,
`engineInProcess` and `engineRoomGuard`. `engineResetActiveRooms` is reserved
for a later patch.

| Config key                     | Environment variable                      |
| ------------------------------ | ----------------------------------------- |
| `batchEventLogs`               | `SIT_OPT_BATCH_EVENT_LOGS`                |
| `batchRoomObservations`        | `SIT_OPT_BATCH_ROOM_OBSERVATIONS`         |
| `viewerSharedObjectRead`       | `SIT_OPT_VIEWER_SHARED_OBJECT_READ`       |
| `viewerSingleSseSerialization` | `SIT_OPT_VIEWER_SINGLE_SSE_SERIALIZATION` |
| `engineCodeCache`              | `SIT_OPT_ENGINE_CODE_CACHE`               |
| `engineRpcV8`                  | `SIT_OPT_ENGINE_RPC_V8`                   |
| `engineInProcess`              | `SIT_OPT_ENGINE_IN_PROCESS`               |
| `engineRoomGuard`              | `SIT_OPT_ENGINE_ROOM_GUARD`               |
| `engineResetActiveRooms`       | `SIT_OPT_ENGINE_RESET_ACTIVE_ROOMS`       |

For CLI launches, each key resolves from lowest to highest priority through
the default, config `optimizations`, config `env` variables and inherited
process environment. Internal programmatic resolver overrides have the highest
priority. The same PowerShell setting applies to headless and Viewer launches.

```powershell
$env:SIT_OPT_BATCH_EVENT_LOGS = '1'
npx sit
npx sit --viewer
```

For direct library calls, pass `optimizations: { batchEventLogs: true }` to
`createWorld`. Explicit options override environment settings per key. A world
created within a worker inherits the run settings for any omitted keys. Both
headless and Viewer launches use fresh workers.

With `batchEventLogs` enabled, each tick reads the configured rooms' event
logs in one `hmget` call, in room order. No read is made for an empty room
list. Each room's JSON is parsed separately. Missing, empty or malformed JSON
produces an empty log for that room. If the batch RPC fails, the tick retries
with individual room reads and their usual error handling. The next tick can
batch again. The default remains `false`, which uses individual reads.
`world.getEventLog(room)` continues to read the requested room directly.

With `batchRoomObservations` enabled, post-step ownership, sampled room
metrics and intermediate RCL reuse one room-object read scoped to the
configured rooms. Sampled metric ticks include all room objects. Other ticks
include objects with a `user` field and room controllers. Pre-step ownership is
still read separately, and final RCL is read during finalization so it
reflects changes made by tick hooks and callbacks. The switch defaults to
`false` and resolves independently from `batchEventLogs`. If the shared read
fails, the tick rejects after event logs have been collected and before event
dispatch and hooks.

With `viewerSharedObjectRead` enabled, Viewer `afterTick` performs one
`rooms.objects.find({})` after the user's `onTick` callback and reuses the
result for the display frame and raw rewind snapshot. If that read fails, one
error is logged, both captures are skipped for that tick, and live execution
continues. After a successful read, frame and rewind errors are handled
independently. The switch defaults to `false`; with it disabled, frame and
rewind retain separate reads. The standalone frame collector accepts optional
`opts.roomObjects`; if omitted it reads the
objects itself. An explicitly supplied empty array is reused as-is.

With `viewerSingleSseSerialization` enabled, the Viewer HTTP server lazily
serializes the latest live frame into one complete SSE event string when a
client first receives it. It shares that string with current and later or
reconnecting clients while the frame remains latest, and skips serialization
when no clients are connected. The cached event is reset on `broadcastStart`
and HTTP server close. After `broadcastEnd`, the last frame remains available
for replay until the next `broadcastStart`. The raw frame is retained until
first serialization, then the encoded event and tick metadata are retained for
reuse. SSE preserves the payload and event order and continues to use HTTP
response buffering. Write failures are isolated to the affected client.
The switch defaults to `false` and resolves independently from
`viewerSharedObjectRead`.

Benchmark reports distinguish requested and effective settings.

With `engineCodeCache` enabled, each runner reuses the active code and its
timestamp per user for the lifetime of its storage connection. Code mutations
invalidate affected entries before storage acknowledges the write. Bulk writes,
deletions and resets may invalidate the entire cache. Runtime restart clears
the cache, and runner shutdown or a closed storage connection removes its
subscriptions. Each tick still reads Memory, segments and console commands and
copies the runtime payload into the isolate. Code publishers should supply a
higher timestamp to trigger the driver's isolate reset. With the switch off,
the runner reads active code from storage on every tick.

With `engineRpcV8` enabled, storage and its clients use V8 serialization for
storage RPC payloads. Each connection checks
the configured codec before sending ordinary RPCs. A mismatch identifies the
client role and the configured codecs. Connections repeat the check after a
storage restart. The four-byte frame length, storage API and JSON value
semantics are unchanged. For example, undefined object properties are omitted,
undefined array entries become `null`, and Buffers use their JSON shape. The
switch defaults to `false` for JSON payloads and is independent of
`engineCodeCache` and engine execution mode.

With `engineInProcess` enabled, a world owns one child process that runs the
main tick, runner, processor and storage. The scenario worker still owns the
world API, report and Viewer hooks. The engine calls its local storage
directly, while the worker's storage connection uses whichever codec
`engineRpcV8` selects. `engineCodeCache` applies to the runner in either mode.
Each world has its own process and storage port, including concurrent worlds
in a single worker. Setting `engineInProcess` to `false` uses the ordinary
storage, runner and processor children.

With `engineRoomGuard` enabled, concurrent requests on a runner share one
pending `ACCESSIBLE_ROOMS` read. The 60-second cache lifetime starts when
the read succeeds. Missing values are not cached, and failed reads can be
retried. A valid empty list (`[]`) is cached. The runtime does not retain a
temporary empty map when the value is missing. This switch is independent of
`ACTIVE_ROOMS` activation and defaults to `false`, preserving the vendor path
when disabled.

## CLI flags

`npx sit demo` runs the bundled bot and smoke scenario. It skips project config
discovery and ignores `BOT_DIST_DIR`. Add `--viewer` for live mode. Omit
`demo` to use your own config, scenario and bot.

The flags below use camelCase. For example, `--distDir` sets the `distDir`
config key.

| Flag                        | Description                                                |
| --------------------------- | ---------------------------------------------------------- |
| `--help`/ `-h`              | -                                                          |
| `--version`/ `-v`           | Print the framework version                                |
| `--config <path>`           | Path to config                                             |
| `--scenariosDir <dir>`      | Directory with scenarios                                   |
| `--distDir <dir>`           | Bot `dist/` directory (flat compiled `.js` modules)        |
| `--memoryFixturesDir <dir>` | Directory with memory fixtures                             |
| `--roomFixturesDir <dir>`   | Directory with room fixtures                               |
| `--snapshotsDir <dir>`      | Directory for saved world snapshots                        |
| `--profilesDir <dir>`       | Directory for profiles                                     |
| `--cacheDir <dir>`          | Directory for server cache                                 |
| `--only <name>`             | Run only one scenario by file name without `.scenario.js`  |
| `--profiling`               | Enable callgrind profiling                                 |
| `--bail`                    | Stop on first error                                        |
| `--timeout <int>`           | Timeout per scenario, ms (default 1800000 = 30 min)        |
| `--jobs <int>`              | Number of parallel workers (default `min(4, CPU cores)`)   |
| `--build`                   | Run the configured `buildCommand` before scenarios         |
| `--viewer`                  | Start the browser viewer UI (see [VIEWER.md](./VIEWER.md)) |
| `--viewerPort <int>`        | Fixed port for the viewer UI server (default: auto)        |

The timeout applies to each scenario individually; there is no global timeout.

## Example for a real bot

```js
'use strict';

module.exports = {
  distDir: './dist',
  scenariosDir: './inter_tests/scenarios',
  memoryFixturesDir: './inter_tests/fixtures',
  roomFixturesDir: './inter_tests/room-fixtures',
  cacheDir: './inter_tests/.cache',
  profilesDir: './inter_tests/profiles',
  buildCommand: 'npm run build', // must produce the flat ./dist directory
};
```

## Example for framework self-test

```js
'use strict';

module.exports = {
  distDir: './examples/mock-bot/dist',
  scenariosDir: './examples/scenarios',
  memoryFixturesDir: './examples/fixtures',
  cacheDir: './examples/.cache',
  profilesDir: './examples/profiles',
};
```

See also [GETTING-STARTED.md](GETTING-STARTED.md) and [API-REFERENCE.md](API-REFERENCE.md).
