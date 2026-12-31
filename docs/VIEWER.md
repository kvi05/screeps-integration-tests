# Viewer

Browser UI for watching and driving integration scenarios in real time:
Canvas 2D room rendering, live server controls, per-tick Memory inspection,
snapshots, and a Scenario Manager for launching runs.

The viewer is served by the CLI process itself (`--viewer`) — no extra
services. It lives under `src/tools/viewer/` and does not affect headless
runs. For how live mode differs from batch (headless) runs — and when to use
which — see [RUN-MODES.md](./RUN-MODES.md).

Each Viewer session has its own HTTP server and Memory history. The queue
handles frames and filters results from cancelled jobs before forwarding other
worker messages to the [session handler](../src/tools/viewer/workerMessages.js).

## Launch

```bash
npx screeps-integration-tests --viewer                    # Scenario Manager
npx screeps-integration-tests --viewer --only smoke-empty # auto-launch one scenario
```

In this repository the same runs are wrapped as npm scripts:

```bash
npm run viewer                       # Scenario Manager (examples config)
npm run viewer -- --only smoke-empty # auto-launch one scenario
```

The CLI prints the URL (a free port is picked automatically; pin it with
`--viewerPort 3100` or `viewerPort` in the config) and blocks until
`Ctrl+C`.

The checkout and npm packages starting with 3.1.0 include the built UI in
`src/tools/viewer/dist/`. Use `npx sit demo --viewer` to try it with a
bundled bot. Only contributors editing the UI need the Vite client dependencies.

Set [`engineInProcess`](./CONFIG.md#optimization-switches) for a single engine
child per world in both live and Scenario Manager batch runs. Stopping or
restarting a run releases that session's engine process. Startup and tick
failures are reported through the scenario's existing failed status.

## Screens and panels

| Panel                | What it does                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Canvas stage**     | Rooms and room-scoped `RoomVisual` commands rendered per tick. Drag to pan, scroll to zoom, click a tile to select it. |
| **Object Inspector** | Objects on the selected tile with full properties; type filter and search.                                             |
| **Console**          | Bot logs (`console` output) with level filter, search, and click-to-jump-to-tick.                                      |
| **Metrics**          | Metric charts (RCL, energy, creeps, tower…) via Chart.js + latest-values table.                                        |
| **Resources**        | Live resource usage: backend RSS/heap/CPU, browser JS heap, buffer fill, storage.                                      |
| **MiniMap**          | Room overview; click to navigate between rooms.                                                                        |
| **Scenario Manager** | Lists `*.scenario.js` from `scenariosDir`; run one or all, headless or interactive.                                    |

## Timeline, replay, snapshots

- The client keeps a **ring buffer** of recent frames (`viewerOptions.replayBuffer`,
  default 3000 ticks) — after a scenario ends (or crashes) you can still scrub
  and replay locally.
- **Rewind** restarts the server from an earlier tick within the buffered zone.
- **Save snapshot** writes the full world state to `snapshotsDir`
  (`--snapshotsDir` / config). Snapshots can be re-launched later from the
  Scenario Manager ("run from snapshot") — no scenario file needed.
- **Memory viewer** shows any bot's Memory at any buffered tick; the server
  reconstructs full Memory from keyframes + diffs, the client never sees diffs.

### Shared room-object read

The `viewerSharedObjectRead` optimization is off by default. Set it to `true`
in `optimizations` or set `SIT_OPT_VIEWER_SHARED_OBJECT_READ=1` to enable it.
During `afterTick`, the Viewer performs one `rooms.objects.find({})` after the
user's `onTick` callback. It uses that result to build the display frame and
the raw rewind snapshot. The frame keeps its display projection and filters;
the rewind snapshot keeps the complete raw object documents.

If the shared read fails, the Viewer logs one read error and skips both frame
capture and rewind capture for that tick. The live session continues. Once the
read succeeds, frame construction and rewind recording handle their own errors
independently. With the optimization disabled, the previous path remains: frame
collection and rewind each perform their own object read. `collectSnapshot`
also remains usable on its own: callers may pass `opts.roomObjects` to reuse a
read, while omitting that option makes it perform its own read. An empty array
is a supplied result and does not trigger another read.

### Shared SSE frame serialization

The `viewerSingleSseSerialization` optimization is off by default. Set it to
`true` in `optimizations` or set
`SIT_OPT_VIEWER_SINGLE_SSE_SERIALIZATION=1` to enable it. The server lazily
serializes the latest live frame into one complete SSE `frame` event string
when a client first receives it, then reuses that event for connected clients
and clients that connect or reconnect later while it is still the latest
frame. With no connected clients, frame updates do not trigger SSE
serialization. The cached event is cleared on `broadcastStart` and when the
HTTP server closes. After `broadcastEnd`, the last frame remains available for
replay until the next `broadcastStart`. The server retains the raw frame until
it first serializes it, then keeps the encoded event and its tick metadata for
reuse.

The server forwards the full worker frame and sends `start`, terrain and
frame events in that order. Each connection uses HTTP response buffering and
handles its own write failures. The switch resolves independently from
`viewerSharedObjectRead`.

## Configuration

```js
// screeps-integration.config.js
module.exports = {
  viewer: false, // always start in viewer mode
  viewerPort: null, // fixed UI server port; null = auto
  viewerOptions: {
    paused: false, // start paused
    speed: 1000, // ticks per second (1000 ≈ max)
    keyframeInterval: 100, // full Memory snapshot every N ticks
    replayBuffer: 3000, // ticks kept in the replay ring buffer
  },
};
```

## Client development (HMR)

The viewer client is a separate Vite package (`src/tools/viewer/client/`).
To work on it with hot reload:

```bash
# terminal 1 — UI server on a pinned port
SIT_VIEWER_PORT=3100 npm run viewer -- --viewerPort 3100

# terminal 2 — Vite dev server on :5173, proxying /api and /snapshots
npm run viewer:dev
```

Open `http://localhost:5173`. The proxy target comes from `SIT_VIEWER_PORT`
(default `3100`).

## Resource monitoring

The **Resources** sidebar tab shows live runtime stats — UI server RSS/heap/CPU,
per-worker usage, browser heap, and frame-buffer fill/storage — with hover
tooltips. The same data is available headless via `GET /api/stats`.

## Troubleshooting

| Symptom                                | Fix                                                               |
| -------------------------------------- | ----------------------------------------------------------------- |
| `Viewer UI is not built` on `--viewer` | Reinstall the package or run `npm run viewer:build` in a checkout |
| Browser shows 404 / blank page         | Same — the prebuilt bundle is missing                             |
| Dev server loads but no data           | `SIT_VIEWER_PORT` doesn't match the UI server port                |
| Port already in use                    | Pass `--viewerPort <free-port>` or clear `viewerPort`             |
