---
name: sit-builders
description: Change spec constructors, room and Memory fixtures, overrides, terrain, canonical room inputs or materialization of initial Screeps world objects.
---

# SIT Builders

Trace the input through [spec.js](../../../src/lib/builders/spec.js),
[roomFixture.js](../../../src/lib/fixtures/roomFixture.js), `buildCanonicalRoom`
in `src/lib/orchestration/initializeWorld.js` and [materialize.js](../../../src/lib/builders/materialize.js).
Find the first stage that loses or changes the value.

## Keep the stages separate

- Construct plain data in `spec.*`. Use shared game constants and preserve
  meaningful zeroes and explicit nulls. Keep database and bot lookup out of constructors.
- Resolve named fixtures, inline fixtures or explicit room fields. Apply overrides
  before ownership defaults. For structures, exclude first, patch matching IDs
  or type and coordinates, then append. Reuse the same base twice in tests to
  expose accidental mutation. Unregister temporary fixtures after each test.
- Leave owner resolution to orchestration. Check a room claimed by a specific
  bot, fallback ownership, explicit IDs and hostile defaults. For terrain,
  check adjacent room exits as well as a single room.
- Materialize canonical objects via the adapter. Keep insert/update decisions
  local to the relevant materializer. Verify the resulting stored fields,
  including identifiers, against the consuming observer.
- For Memory, follow `resolveInitialMemoryByBot` in
  [memory.js](../../../src/lib/builders/memory.js). Check fixture names, direct
  values and per-bot maps. Nested objects merge, arrays replace and undefined
  override values are skipped. Verify isolation between bots.

## Verify each affected stage

Run `npm test -- --runInBand tests/spec.test.js tests/roomFixture.test.js tests/buildCanonicalRoom.test.js tests/materialize.test.js`.
Use `tests/memory.test.js` or `tests/terrain.test.js` for those branches.
Exercise `npm run test:integration -- --only world-spawn` or `--only terrain-custom`.
Keep the [fixture guide](../../../docs/FIXTURES-GUIDE.md), [multi-room guide](../../../docs/MULTI-ROOM-GUIDE.md)
and public examples aligned with changed inputs.
