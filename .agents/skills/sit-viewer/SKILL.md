---
name: sit-viewer
description: Implement or debug the Screeps Viewer HTTP and SSE server, live controls, Memory history, replay, React components or Canvas rendering.
---

# SIT Viewer

Identify whether the issue occurs at the live edge, in buffered playback,
after completion or on reconnect. Reproduce with `npm run viewer` for the
Scenario Manager or `node bin/screeps-integration-tests.js demo --viewer`
for a single run. See the [Viewer guide](../../../docs/VIEWER.md) for HMR.

## Trace the smallest affected path

- For a command, follow `client/src/api/client.js` through `server.js`,
  `runViewerMode.js`, `scenarioRunner.js` and `liveControl.js` in [the Viewer](../../../src/tools/viewer).
  Send changes to the world through the tick interceptor. Scheduling and
  worker cancellation belong to [sit-runner](../sit-runner/SKILL.md).
- In `workerMessages.js` bind status, Memory and snapshot messages to the session.
  Keep frame delivery and stale result suppression in `scenarioRunner.js`.
  Exercise both with `tests/viewerMessages.test.js` and `tests/viewerMode.test.js`.
- Pass resolved optimization requests to the HTTP server and to each worker.
  Keep the frame capture and SSE serialization switches independent.
  For `engineInProcess`, verify stop and restart against the worker's dedicated
  engine child and keep failure status tied to the active worker.
- `viewerSharedObjectRead` defaults to `false`. When enabled, in `afterTick`
  read `rooms.objects.find({})` once after the user's `onTick`, then pass the
  same documents to frame collection and raw rewind capture. A failed shared
  read logs once, skips both captures for that tick and leaves live running.
  Once the read succeeds, isolate frame construction and rewind recording
  errors. Keep the disabled path's two reads. The standalone
  `collectSnapshot(adapter, roomStatus, report, tickNum, opts)` reads itself when
  `opts.roomObjects` is absent; an empty supplied array must be reused.
- `viewerSingleSseSerialization` defaults to `false` and is independent from
  frame capture. When enabled, lazily serialize the latest live frame as one
  complete SSE event string on the first client delivery, then share it with
  current and reconnecting clients. Skip serialization with no clients.
  Clear the cached event on `broadcastStart` and HTTP server close. Preserve
  replay of the last frame after `broadcastEnd` until the next
  `broadcastStart`. Preserve payload, worker IPC and event order. Isolate
  response write failures to their client and use HTTP response buffering.
- For updates, compare the emitted IPC payload, SSE event, client listener
  and state transition in `client/src/App.jsx`. Update `src/lib/types.js`
  and `client/src/api/types.js` together for shared frame changes. Test initial
  connection and reconnect with the last terrain, frame and paused state.
- Distinguish scrubbing local frames from rewinding the running world. Keep
  server controls tied to a live worker. After end, allow buffered replay.
  Verify the selected tick matches the console, Memory and inspector.
  Reconstruct Memory from a keyframe and deltas in the parent. Check history
  eviction and invalidation of future state on rewind.
- Keep geometry and drawing in `client/src/canvas`. Handle DOM events and
  repaint scheduling in `CanvasStage.jsx`. Reuse cached layers, coalesce
  gesture draws and clean up scheduled work and listeners on unmount.

## Verify the shipped UI

Run `npm test -- --runInBand tests/viewerServer.test.js tests/liveControl.test.js`.
For history changes use `tests/memoryHistory.test.js` and `tests/rewind.test.js`.
Add a regression under `src/tools/viewer/client/tests`, then run
`npm run viewer:build` and `npm run viewer:test`. Inspect the built UI in the
affected mode. Review `git status --short -- src/tools/viewer/dist` and commit
generated files with client changes. Verify the packed version when asset paths change.

For transport timing, run the [Viewer benchmark profile](../../../CONTRIBUTING.md#tick-performance-benchmark).
The adapter records the live interceptor and frame delivery through IPC and
loopback SSE. Keep the benchmark timestamps and bot payloads out of persisted
reports. Measure browser rendering separately when a change affects Canvas.
