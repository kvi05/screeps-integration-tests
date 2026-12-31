---
name: sit-orchestration
description: Change createWorld, world.run, world.tick, snapshot restoration, tick hooks, events, stop conditions, finalization or cross-world report lifetimes.
---

# SIT Orchestration

Read [world.js](../../../src/lib/orchestration/world.js) alongside the
[lifecycle guide](../../../docs/INTEGRATION-TESTS.md). Identify the affected phase
and distinguish caller options, per-world state and worker-wide state.

## Preserve ordering

1. Resolve snapshot input before validating rooms. Use `readSnapshot` for the
   shared format checks. Relative paths in `createWorld` resolve via `snapshotsDir`.
   Derive missing room and bot specs from metadata. Preserve explicit overrides.
2. Prepare the server, add bots, resolve per-room ownership, materialize, start,
   activate the engine watch and initialize bot state. Restore after initialization.
   In `initializeWorld.js` register cleanup as each resource is acquired.
   Replace raw disposal with the wrapped function after activation. Test rollback
   and report registration at handoff with `tests/initializeWorld.test.js`.
   Remap old owners to fresh bot IDs and resume from saved `env.gameTime`.
3. Prefer `opts.tickInterceptor` over the worker hook. A stop from `beforeTick`
   must skip engine advancement. Otherwise snapshot owners, run the guarded server
   tick, observe rooms and bots, dispatch events, await `onTick` and `afterTick`,
   evaluate the stop condition and refresh the report. Keep the pre-increment
   tick number for samples even though `report.ticksRun` has advanced.
   Exercise [worldTick.js](../../../src/lib/orchestration/worldTick.js) through
   both loops with `tests/worldTick.test.js` before changing the sequence.
   Preserve the internal `TickTimingsObserver` for the [tick benchmark](../../../CONTRIBUTING.md#tick-performance-benchmark).
   It receives one sample after a completed step and performs no I/O. Keep
   timers out of the default step when the observer is unset.
   With `batchRoomObservations` enabled, the shared post-step room-object read
   supplies ownership, sampled room metrics and intermediate RCL. Preserve
   pre-step ownership for event attribution. Final RCL remains a finalization
   read after callbacks. Resolve the switch independently from batched event
   logs, and let a failed shared read reject the tick before event dispatch or
   hooks.
4. `run()` honors an existing stop reason, applies delay between ticks, exports
   profiles and finalizes on exit. `tick(n)` checks `until.maxTicks` on entry
   and shares the single-tick path. Preserve these differences when extracting code.
   Surface the original tick error if profile export or finalization also fails.
5. Dispose evaluation helpers and the runtime. Freeze each tracked report in
   `finally`. Keep metrics, errors and final Memory per world. Only aggregate
   counters through [worldReports.js](../../../src/lib/orchestration/worldReports.js).

World options inherit resolved run optimization settings per key. Preserve
explicit world overrides when scenarios rebuild their options.

## Verify observable results

Run `npm test -- --runInBand tests/world.test.js tests/tickHooks.test.js tests/finalize.test.js tests/worldReports.test.js`.
For restore changes add `tests/createWorldSnapshot.test.js` and `tests/restoreState.test.js`.
Use `npm run test:integration -- --only world-control-flow` or `--only snapshot-flow`.
Check early stop, a throwing callback, the first tick after restore and disposal
of two successive worlds as relevant. Keep [world contracts](../../../docs/API-REFERENCE.md) current.
