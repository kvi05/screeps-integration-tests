---
name: sit-observers
description: Implement or debug per-tick observations in screeps-integration-tests. Use for event logs, ownership, sampled room or bot metrics, stop predicates and frame collection.
---

# SIT Observers

Find the first missing value on the path from storage to observation to report.
Start in [observers](../../../src/lib/observers) and check when
[worldTick.js](../../../src/lib/orchestration/worldTick.js) invokes the reader.
Use `tests/worldTick.test.js` to verify the order and sample numbers after restore.

## Choose the right clock and identity

- Read through the adapter. Keep collection free of game-state mutations.
  Return data to the accumulator or sampler. Preserve the difference between
  missing rows, a measured zero and a failed read.
- The engine replaces its room event log every tick. Read and accumulate each
  tick even when metric sampling is sparse. Preserve pre-tick ownership so a
  destroyed object's events can still be attributed after the tick.
- With `batchEventLogs` enabled, read configured rooms in order using the
  storage adapter's batch hash read. Skip empty room lists and parse each value
  independently. Fall back to the existing per-room reads and diagnostics
  when the batch RPC fails, for that tick only. Keep the public single-room
  reader unchanged.
- For a new metric update the room or bot collector in `metrics.js`, the shared
  sample type and its consumers. Use room names for room samples. Query a bot
  by user ID and record it by username. A missing user yields no bot sample.
  Keep sampling in orchestration. With `every: 3` and ticks 0–6 expect 0, 3, 6.
  Check the entity switch and disabled sampling separately.
- With `batchRoomObservations` enabled, reuse the per-world post-step room
  object observation for ownership, sampled room metrics and intermediate RCL.
  Keep pre-step ownership in its original phase for event attribution. Keep
  final RCL as a fresh finalization read so callbacks can mutate the controller
  before the reported final value is collected. A shared observation failure
  must reject the tick. Preserve the
  independent `batchEventLogs` path and verify both switch combinations.
- In `predicate.js` preserve the hard tick bound before Memory reads, then
  fresh Memory for predicate and signal evaluation. Exercise asynchronous
  predicates and the reported reason when a predicate throws.
- `snapshot.js` builds a display frame. Store only relevant room objects and
  console lines for the requested tick. Clear terrain caches between isolated
  tests. World save/restore uses a separate database dump and restore path.
- Viewer rewind snapshots can reuse a full post-`onTick` object read through
  `collectSnapshot(adapter, roomStatus, report, tickNum, opts)`. Read locally when
  `opts.roomObjects` is absent, and treat an empty supplied array as valid.
  This raw rewind data remains distinct from the filtered display frame. The
  Viewer caller owns read-failure behavior; the standalone collector keeps
  its own read capability.

## Verify the handoff

Use `npm test -- --runInBand tests/metrics.test.js tests/ownership.test.js tests/eventLog.test.js tests/worldTick.test.js tests/finalize.test.js`
or the focused `tests/predicate.test.js` and `tests/snapshot.test.js`.
Run `npm run test:integration -- --only metrics-multi-room` for sampling.
For a new field check query and CSV behavior with [sit-assertions](../sit-assertions/SKILL.md)
and update the [API reference](../../../docs/API-REFERENCE.md).
