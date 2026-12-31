# API Reference

Complete reference for the public API of `screeps-integration-tests`. Other
documents reference this one; duplication is kept to a minimum.

## Table of Contents

- [1. Main entry point: createWorld](#1-main-entry-point-createworld)
- [2. WorldInstance](#2-worldinstance)
- [3. Spec constructors](#3-spec-constructors)
- [4. Materialize](#4-materialize)
- [5. Room fixtures API](#5-room-fixtures-api)
- [6. Memory fixtures API](#6-memory-fixtures-api)
- [7. Assertions API](#7-assertions-api)
- [8. Metrics API](#8-metrics-api)
- [9. onTick, events and registerEvent](#9-ontick-events-and-registerevent)
- [10. Direct database access](#10-direct-database-access)
- [11. report](#11-report)
- [12. Profiling](#12-profiling)
- [13. Timeout](#13-timeout)
- [14. Core types](#14-core-types)
- [15. World helpers](#15-world-helpers)
- [Sub-path exports](#sub-path-exports)

## Sub-path exports

| Import path                                   | Exports                                       |
| --------------------------------------------- | --------------------------------------------- |
| `screeps-integration-tests`                   | `{ createWorld, spec }`                       |
| `screeps-integration-tests/assertions`        | `{ assertBotWorked, assertNoErrors, … }`      |
| `screeps-integration-tests/metrics`           | `{ MetricsReport, MetricsRegression }`        |
| `screeps-integration-tests/metric-assertions` | `{ MetricsAssert }`                           |
| `screeps-integration-tests/memory-fixtures`   | `{ loadMemoryFixture, … }`                    |
| `screeps-integration-tests/room-fixtures`     | `{ getRoomFixture, … }`                       |
| `screeps-integration-tests/world-helpers`     | `{ createWorldHelpers }`                      |
| `screeps-integration-tests/events`            | `{ EVENT_ATTACK, EVENT_OBJECT_DESTROYED, … }` |
| `screeps-integration-tests/errors`            | `{ FrameworkError, … }`                       |
| `screeps-integration-tests/constants`         | `{ STRUCTURE_SPAWN, WORK, … }`                |
| `screeps-integration-tests/snapshot`          | `{ readSnapshot, restoreState }`              |

See `package.json` for the full list of exports.

## 1. Main entry point: createWorld

`createWorld(opts)` creates a world: server, rooms, bots, objects, memory and
returns a `WorldInstance`.

### Minimal example

```javascript
const { createWorld, spec } = require('screeps-integration-tests');

const world = await createWorld({
  rooms: [
    {
      name: 'W0N1',
      controller: spec.controller({ level: 2 }),
      sources: [spec.source(15, 15)],
      structures: [spec.spawn(25, 25)],
    },
  ],
  bots: [{ username: 'bot', rooms: ['W0N1'] }],
  ticks: 100,
});
```

### Example with fixture and overrides

```javascript
const world = await createWorld({
  rooms: [
    {
      name: 'W0N1',
      roomFixture: 'rcl3-stable',
      roomOverrides: {
        exclude: ['tower'],
        controller: { safeMode: 20000 },
      },
    },
  ],
  bots: [{ username: 'bot', rooms: ['W0N1'] }],
  memory: 'rcl3-stable',
  ticks: 200,
});
```

> `rcl3-stable` is an example fixture name; fixtures are not shipped with the package,
> create your own. See [FIXTURES-GUIDE.md](./FIXTURES-GUIDE.md).

### createWorld options

| Option            | Type                             | Purpose                                                                                   |
| ----------------- | -------------------------------- | ----------------------------------------------------------------------------------------- |
| `rooms`           | `RoomSpecInput[]`                | At least one room, explicit or derived from a snapshot.                                   |
| `snapshot`        | `string \| Object`               | Saved world file or object. See [Restoring a world](#restoring-a-world).                  |
| `snapshotsDir`    | `string`                         | Base for relative snapshot paths. Defaults to `SIT_SNAPSHOTS_DIR` or `./snapshots`.       |
| `bots`            | `BotInput[]`                     | Bots: `[{ username, rooms, x?, y?, modules?, logLevel?, profiling? }]`                    |
| `memory`          | `MemoryInput \| MemoryByBot`     | Initial Memory: string (fixture) or per-bot map                                           |
| `memoryOverrides` | `Object \| MemoryByBot`          | Deep-merge patches on top of `memory`; without base become initial memory                 |
| `optimizations`   | `Partial<Optimizations>`         | Independent boolean switches; see [configuration](./CONFIG.md#optimization-switches).     |
| `ticks`           | `number=100`                     | Soft limit: only affects `world.run()`                                                    |
| `profiling`       | `boolean=false`                  | Enable callgrind profiling, see [Profiler](https://github.com/screepers/screeps-profiler) |
| `logLevel`        | `'all' \| 'error' \| 'warn'`     | Threshold for `report.logs` (default `'all'`)                                             |
| `maxConsoleLines` | `number=10000`                   | Total limit of `errors + warnings + logs` lines                                           |
| `metrics`         | `MetricsOpts`                    | `{ every, rooms, bots }` (`colonies`/`world` not implemented)                             |
| `until`           | `UntilOpts`                      | Hard stop condition                                                                       |
| `onTick`          | `(world, tick) => Promise<void>` | Callback on each tick, called after bot-tick and before predicate                         |
| `events`          | `EventSpec[]`                    | Declarative events by tick                                                                |

Optimization options may be supplied directly, for example
`createWorld({ rooms, optimizations: { batchEventLogs: true, engineInProcess: false } })`.
Explicit values override environment settings per key. Unspecified values
inherit the worker settings or resolve from the environment for direct calls.
The [configuration table](./CONFIG.md#optimization-switches) lists all keys.

### Restoring a world

Pass a [Viewer snapshot](./VIEWER.md#timeline-replay-snapshots) to `createWorld({ snapshot: 'state.json' })`.
The framework uses the saved room and bot metadata unless you supply overrides.
It restores the world after initialization and resumes at `snapshot.env.gameTime`.
Dispose of the world in a `finally` block as usual.

The `screeps-integration-tests/snapshot` entry point also exposes two helpers.

- `readSnapshot(input)` accepts a parsed object or reads a JSON file synchronously.
  Relative file paths here start at the working directory. It checks for
  `db['rooms.objects']` and `env.gameTime`. Launching a world also needs the saved metadata.
- `await restoreState(adapter, bots, snapshot, extras?)` overwrites the running
  server's state in place and returns `{ tick, rooms, bots }` with the restored
  tick and counts. Use `createWorld` for a fresh server with bot ID remapping.

### Terrain

Custom room terrain can be specified via the `terrain` field in `RoomSpecInput`,
`RoomFixtureSpec`, or `RoomOverrides`. Three formats are supported (auto-detected):

#### Positional format (recommended)

```javascript
const world = await createWorld({
  rooms: [
    {
      name: 'W0N1',
      terrain: {
        walls: [
          { x: 10, y: 10 },
          { x: 11, y: 10 },
        ],
        swamps: [{ x: 20, y: 20 }],
      },
      controller: spec.controller({ level: 1 }),
      structures: [spec.spawn(25, 25)],
    },
  ],
  bots: [{ username: 'bot', rooms: ['W0N1'] }],
});
```

#### Matrix format

A 50×50 array (`0` = plain, `1` = WALL, `2` = SWAMP):

```javascript
const { TERRAIN_MASK_WALL, TERRAIN_MASK_SWAMP } = require('screeps-integration-tests/constants');
const matrix = Array.from({ length: 50 }, () => new Array(50).fill(0));
matrix[10][10] = TERRAIN_MASK_WALL;
matrix[20][20] = TERRAIN_MASK_SWAMP;

// terrain: matrix
```

#### Callback format

Full access to the TerrainMatrix API:

```javascript
terrain: (matrix) => {
  matrix.set(25, 25, 'swamp');
  matrix.set(10, 10, 'wall');
},
```

> **Border walls:** The framework automatically applies wall tiles at room borders
> that do NOT face another declared room, even when custom terrain is specified.
> This ensures correct `Game.map.describeExits` between adjacent rooms in multi-room
> scenarios. Custom terrain is applied on top of border walls. Avoid placing
> non-wall terrain at room edges to preserve correct exit behaviour.

### UntilOpts

| Field       | Type       | Description                                                                                            |
| ----------- | ---------- | ------------------------------------------------------------------------------------------------------ |
| `maxTicks`  | `number`   | Hard limit. Respected by both `run()` and `tick()`. Not to be confused with `opts.ticks` (soft limit). |
| `predicate` | `Function` | `async (world) => boolean`. Checked every tick.                                                        |
| `signal`    | `string`   | Field name in bot Memory. If truthy — stop.                                                            |
| `signalBot` | `string`   | Bot to check `signal` on. If not specified — checks all.                                               |

### Memory and memoryOverrides

`memory` can be:

- a string — memory fixture name (single-bot shorthand);
- an object `{ fixture: 'name', ...overrides }`;
- an inline object;
- for multi-bot — must be a map `{ username: memoryInput }`.

```javascript
// single-bot
const world = await createWorld({
  bots: [{ username: 'bot', rooms: ['W0N1'] }],
  memory: 'rcl3-stable',
});

// multi-bot
const world = await createWorld({
  bots: [
    { username: 'mainBot', rooms: ['W0N1'] },
    { username: 'reserveBot', rooms: ['W0N2'] },
  ],
  memory: {
    mainBot: 'rcl3-stable',
    reserveBot: { fixture: 'rcl3-stable', colonies: { W0N2: { stage: 'reserve' } } },
  },
  memoryOverrides: {
    mainBot: { flags: { defend: true } },
  },
});
```

`memoryOverrides` deep-merge over `memory`:

- plain objects are merged recursively;
- arrays and primitives are replaced;
- `undefined` in the patch is ignored (does not erase the field);
- `null` in the patch replaces the field.

## 2. WorldInstance

`createWorld()` returns an object with the following methods and fields.

### Methods

| Method                                 | Purpose                                                            |
| -------------------------------------- | ------------------------------------------------------------------ |
| `world.run()`                          | Run the scenario until `opts.ticks` / `until.maxTicks` / predicate |
| `world.tick(n)`                        | Execute `n` ticks; respects `until.maxTicks`, ignores `opts.ticks` |
| `world.exec(code, username?)`          | Execute JS code in bot context                                     |
| `world.evalInBot(code, username?)`     | Evaluate JS code in bot context and resolve with the result        |
| `world.spawnCreep(spec)`               | Create a creep. See `CreepSpecCanonical` (§14) for spec format.    |
| `world.createStructure(spec)`          | Create a structure via spec (see §Helpers)                         |
| `world.eventLog(room)`                 | Event log for the room for the current tick                        |
| `world.readMemory(username?)`          | Read bot Memory                                                    |
| `world.writeMemory(username, patch)`   | Deep-merge patch into bot Memory                                   |
| `world.botId(bot?)`                    | Bot `_id` by username, index, or the only bot                      |
| `world.registerEvent(action, handler)` | Register a handler for `opts.events`                               |
| `world.setTicksToDowngrade(room, n)`   | Set controller downgrade timer (see §Helpers)                      |
| `world.setHitsStructure(id, hits)`     | Set structure HP (see §Helpers)                                    |
| `world.damageHitsStructure(id, dmg)`   | Damage a structure (see §Helpers)                                  |
| `world.deleteStructure(id)`            | Delete a structure from DB (see §Helpers)                          |
| `world.getRcl(roomName)`               | Read RCL of a room from DB                                         |
| `world.find(query)` / `findOne`/…      | Search objects in `rooms.objects` (see §Helpers)                   |
| `world.dispose()`                      | Stop the server and remove the cache directory                     |

### Fields

| Field          | Purpose                            |
| -------------- | ---------------------------------- |
| `world.report` | Accumulated report (`WorldReport`) |
| `world.server` | Runtime server instance            |
| `world.bots`   | `Record<username, Bot>`            |
| `world.rooms`  | `Record<name, RoomStatus>`         |

### Examples

#### Step-by-step run

```javascript
await world.tick(10);
await world.spawnCreep(spec.dummyTarget(10, 10, { roomName: ROOM_NAME }));
await world.tick(40);
```

#### Working with Memory

```javascript
const memory = await world.readMemory('bot');
await world.writeMemory('bot', { test: { enabled: true } });
```

#### Event log

```javascript
const { EVENT_OBJECT_DESTROYED } = require('screeps-integration-tests/events');
const events = await world.eventLog('W0N1');
const destroyed = events.some((e) => e.event === EVENT_OBJECT_DESTROYED);
```

### Details

#### `world.run()` / `world.tick(n)`

- `tick()` before `run()` counts toward the total limit: after `tick(3)`, calling `run()` will only run up to `opts.ticks`.
- A second `run()` after reaching `opts.ticks` or `until.maxTicks` **does not add** ticks — `stopReason` is already set.
- `tick(n)` after `run()` continues ticking (if no `until`), ignoring the soft limit `opts.ticks`.
- Both `run()` and `tick(n)` respect `until.maxTicks` — a hard limit that cannot be exceeded.

## 3. Spec constructors

```javascript
const { spec } = require('screeps-integration-tests');
```

`spec` — pure plain-object constructors. No database writes.

### Structures

| Function                           | Purpose               |
| ---------------------------------- | --------------------- |
| `spec.structure(type, x, y, opts)` | Universal constructor |
| `spec.spawn(x, y, opts)`           | Spawn                 |
| `spec.tower(x, y, opts)`           | Tower                 |
| …                                  | exc.                  |

`opts` for structures:

- `roomName?: string`
- `userId?: string` — owner (explicit; no auto-defaults)
- `id?: string` — specific `_id` (for memory fixture)
- `name?: string` — name (for spawn)
- `energy?, energyCapacity?, storeCapacity?, hits?, hitsMax?, notifyWhenAttacked?`
- `overrides?: Object` — arbitrary additional fields

For types without a dedicated helper, use `spec.structure` with constants from
`screeps-integration-tests/constants`:

```javascript
const { STRUCTURE_RAMPART } = require('screeps-integration-tests/constants');
const rampart = spec.structure(STRUCTURE_RAMPART, 25, 25, { roomName: 'W0N1' });
```

### Sources and controller

```javascript
spec.source(15, 15, { roomName: 'W0N1', energy: 3000 });
spec.controller({ roomName: 'W0N1', level: 3, safeMode: 20000, userId: botId });
```

### Rooms

| Function                    | Purpose                 |
| --------------------------- | ----------------------- |
| `spec.baseRoom(name, opts)` | Standard RCL1 base room |

`spec.baseRoom(name)` returns a ready-to-use room input for `createWorld({ rooms: [*baseRoom*] })`
`opts` creates a `roomOverrides` field, which is returned in the object

```javascript
spec.baseRoom('W0N1');
/*
{
  name: 'W0N1',
  controller: controller({ level: 1, x: 32, y: 32 }),
  sources: [source(15, 15), source(35, 35)],
  structures: [spawn(25, 25)],
}
*/




// RCL2 + a tower + a bot creep
spec.baseRoom('W0N1', {
  controller: { level: 2 },
  append: [spec.tower(20, 20)],
  creeps: [spec.creep(25, 24, { name: 'harvester1' })],
}),
/*
{
  ...
  roomOverrides: {controller: { level: 2 }, ...}
}
*/
```

### Creeps

| Function                       | Purpose                 |
| ------------------------------ | ----------------------- |
| `spec.creep(x, y, opts)`       | Normal creep            |
| `spec.invader(x, y, opts)`     | Invader (`userId: '2'`) |
| `spec.dummyTarget(x, y, opts)` | Target dummy creep      |

### Custom specs via `overrides`

`spec.structure()` is the only constructor that supports arbitrary
custom fields via **nested** `overrides`.

```javascript
const { STRUCTURE_LAB } = require('screeps-integration-tests/constants');

const lab = spec.structure(STRUCTURE_LAB, 26, 26, {
  roomName: 'W0N1',
  userId: botId,
  // nested overrides — arbitrary fields
  overrides: { mineralType: 'X', mineralAmount: 3000 },
});
```

## 4. Materialize

`materialize*` is an internal layer that knows the DB schema. It is not usually called from
scenarios; `createWorld()` does it automatically. The public API does not export
materializers.

## 5. Room fixtures API

```javascript
const {
  getRoomFixture,
  hasRoomFixture,
  loadRoomFixture,
  applyRoomOverrides,
  registerRoomFixture,
  unregisterRoomFixture,
} = require('screeps-integration-tests/room-fixtures');
```

A room fixture is a declarative description of a room. Register via
`registerRoomFixture` or auto-load from `roomFixturesDir` (see
[FIXTURES-GUIDE.md](./FIXTURES-GUIDE.md)). The `memoryFixturesDir` config option
controls where `*.memory.json` snapshots are located.

| Function                                 | Purpose                                |
| ---------------------------------------- | -------------------------------------- |
| `getRoomFixture(name)`                   | Get a fixture by name                  |
| `hasRoomFixture(name)`                   | Check if it exists                     |
| `loadRoomFixture(name)`                  | Load a fixture (returns `{ fixture }`) |
| `applyRoomOverrides(fixture, overrides)` | Apply overrides                        |
| `registerRoomFixture(name, fixture)`     | Register a fixture at runtime          |
| `unregisterRoomFixture(name)`            | Remove a fixture from the registry     |

## 6. Memory fixtures API

```javascript
const { loadMemoryFixture, hasMemoryFixture, saveMemoryFixture, deepMergeMemory } = require('screeps-integration-tests/memory-fixtures');
```

| Function                                 | Purpose                            |
| ---------------------------------------- | ---------------------------------- |
| `loadMemoryFixture(name)`                | Read `*.memory.json`               |
| `hasMemoryFixture(name)`                 | Check existence                    |
| `saveMemoryFixture(name, memory, opts?)` | Save a snapshot                    |
| `deepMergeMemory(target, ...src)`        | Deep-merge (plain objects recurse) |

## 7. Assertions API

```javascript
const {
  assertNoErrors,
  assertBotWorked,
  assertRclAtLeast,
  assertRclBelow,
  assertObjectDestroyed,
  assertObjectNotDestroyed,
  assertNoBotObjectDestroyed,
  assertObjectAttacking,
  assertObjectNotAttacking,
  assertObjectDamaged,
  assertObjectNotDamaged,
  assertBotUserDamaged,
  assertBotUserNotDamaged,
  assertBotUserAttacking,
  assertBotUserNotAttacking,
} = require('screeps-integration-tests/assertions');
```

| Category  | Function                                      | Purpose                         |
| --------- | --------------------------------------------- | ------------------------------- |
| Viability | `assertNoErrors(report)`                      | No errors in logs               |
| Viability | `assertBotWorked(report)`                     | Bot ran ticks, Memory not empty |
| RCL       | `assertRclAtLeast(report, room, n)`           | `RCL >= n`                      |
| RCL       | `assertRclBelow(report, room, n)`             | `RCL < n`                       |
| Destroyed | `assertObjectDestroyed(report, opts)`         | Object(s) destroyed             |
| Destroyed | `assertObjectNotDestroyed(report, opts)`      | Objects NOT destroyed           |
| Destroyed | `assertNoBotObjectDestroyed(report, opts)`    | Bot structures not destroyed    |
| Combat    | `assertObjectAttacking(report, objectId)`     | Attack occurred                 |
| Combat    | `assertObjectNotAttacking(report, objectId)`  | No attack occurred              |
| Combat    | `assertObjectDamaged(report, targetId)`       | Damage received                 |
| Combat    | `assertObjectNotDamaged(report, targetId)`    | No damage received              |
| Combat    | `assertBotUserDamaged(report, username)`      | Bot object took damage          |
| Combat    | `assertBotUserNotDamaged(report, username)`   | Bot objects did NOT take damage |
| Combat    | `assertBotUserAttacking(report, username)`    | Bot initiated an attack         |
| Combat    | `assertBotUserNotAttacking(report, username)` | Bot did NOT attack              |

## 8. Metrics API

Metrics are time-series data collected during a run. The architecture is uniform across
all entity types (`rooms`, `colonies`, `bots`, `world`): the methods for working with
series are the same, but **the set of fields differs per entity**. For example,
`rooms` has `rcl` and `energyAvailable`, `bots` will have `cpu` and `gcl`, etc.

Three classes form the pipeline:

| Class               | Sub-path              | Purpose                                   |
| ------------------- | --------------------- | ----------------------------------------- |
| `MetricsReport`     | `…/metrics`           | Storage, queries, aggregation, CSV export |
| `MetricsAssert`     | `…/metric-assertions` | Assertions on metric values               |
| `MetricsRegression` | `…/metrics`           | Comparison with baseline                  |

### Quick start

```javascript
const { MetricsAssert } = require('screeps-integration-tests/metric-assertions');
const { MetricsReport, MetricsRegression } = require('screeps-integration-tests/metrics');

const world = await createWorld({
  // …
  metrics: { every: 10, rooms: true },
});
await world.run();

const report = world.report;
const m = report.metrics; // MetricsReport

// Queries (entityType = 'rooms' | 'colonies' | 'bots' | 'world')
const series = m.series('rooms', 'W0N1'); // generic access
const latest = m.latest('rooms', 'W0N1'); // latest sample
// Short wrappers:
const same = m.room('W0N1'); // ≡ series('rooms', …)
const last = m.latestRoom('W0N1'); // ≡ latest('rooms', …)

// Aggregation (works with any numeric field of any entity)
m.average(series, 'rcl');
m.sum(series, 'energyAvailable');
m.delta(series, 'rclProgress');

// Assertions
const ma = new MetricsAssert(m);
ma.latestAtLeast('rooms', 'W0N1', 'rcl', 3);

// CSV
const csv = m.toCsv({ entityTypes: ['rooms'] });

// Regression
const baseline = MetricsReport.fromJSON(/* … */);
const reg = new MetricsRegression(baseline);
reg.compare(m, 'rooms', 'W0N1', 'rcl', { aggregator: 'average' });
```

### Metrics collection

```javascript
metrics: { every: 1, rooms: true }
```

| Field      | Type      | Purpose                                     |
| ---------- | --------- | ------------------------------------------- |
| `every`    | `number`  | Sampling interval in ticks (`0` — disabled) |
| `rooms`    | `boolean` | Collect room metrics (default `true`)       |
| `colonies` | `boolean` | **Not implemented** — throws an error       |
| `bots`     | `boolean` | Collect bot metrics (default `false`)       |
| `world`    | `boolean` | **Not implemented** — throws an error       |

### CSV export

```javascript
const csv = report.metrics.toCsv({ entityTypes: ['rooms'], metrics: ['rcl', 'energyAvailable'] });
```

The `toCsv()` method accepts the same options as `flatten()`: `entityTypes` for filtering
by entity type and `metrics` for filtering by metric names.

### Method reference

#### MetricsReport

Time-series metrics storage. The instance is available as `report.metrics`.

**Writing:**

| Method                                         | Purpose                                                                    |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| `m.append(entityType, entityId, tick, values)` | Add a sample. `values` is a plain object with metric fields (not mutated). |

**Reading series:**

| Method                           | Purpose                                          |
| -------------------------------- | ------------------------------------------------ |
| `m.series(entityType, entityId)` | Get entity time-series. Empty `[]` if not found. |
| `m.room(roomName)`               | ≡ `series('rooms', roomName)`                    |
| `m.colony(colonyName)`           | ≡ `series('colonies', colonyName)`               |
| `m.bot(botName)`                 | ≡ `series('bots', botName)`                      |

**Reading latest sample:**

| Method                           | Purpose                            |
| -------------------------------- | ---------------------------------- |
| `m.latest(entityType, entityId)` | Latest sample or `undefined`.      |
| `m.latestRoom(roomName)`         | ≡ `latest('rooms', roomName)`      |
| `m.latestColony(colonyName)`     | ≡ `latest('colonies', colonyName)` |
| `m.latestBot(botName)`           | ≡ `latest('bots', botName)`        |

**Reading by tick:**

| Method                                 | Purpose                                                                                                               |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `m.atTick(entityType, entityId, tick)` | Sample exactly at tick `tick` or `undefined`. No interpolation.                                                       |
| `m.snapshotAtTick(entityType, tick)`   | Snapshot of all entities of a type at a tick: `{[entityId]: sample}`. Only for map-types (`rooms`/`colonies`/`bots`). |

**Aggregation:**

| Method                          | Purpose                                                                                       |
| ------------------------------- | --------------------------------------------------------------------------------------------- |
| `m.values(series, metricName)`  | Array of `[{ tick, value }]` — only finite numbers.                                           |
| `m.average(series, metricName)` | Average over series or `undefined`.                                                           |
| `m.sum(series, metricName)`     | Sum over series.                                                                              |
| `m.delta(series, metricName)`   | Difference between last and first values. `undefined` if <2 samples.                          |
| `m.rate(series, metricName)`    | Average change per tick: `delta / tickDelta`. `undefined` if <2 samples or `tickDelta === 0`. |

**Export:**

| Method               | Purpose                                                                      |
| -------------------- | ---------------------------------------------------------------------------- |
| `m.flatten(opts?)`   | Flat array `[{entityType, entityId, tick, metric, value}]`.                  |
| `m.toCsvRows(opts?)` | Array of CSV strings (with header).                                          |
| `m.toCsv(opts?)`     | CSV string. `opts.entityTypes` — filter by types, `opts.metrics` — by names. |

**Serialization:**

| Method                         | Purpose                                       |
| ------------------------------ | --------------------------------------------- |
| `m.toJSON()`                   | Plain object for `JSON.stringify`.            |
| `MetricsReport.fromJSON(json)` | Restore from JSON (e.g., baseline from file). |

**Getters (for backward compatibility with `report.metrics.rooms` etc.):**

| Getter       | Type                     |
| ------------ | ------------------------ |
| `m.rooms`    | `{[roomName]: series}`   |
| `m.colonies` | `{[colonyName]: series}` |
| `m.bots`     | `{[botName]: series}`    |
| `m.world`    | `MetricSeries` (flat)    |

#### MetricsAssert

Assertion helpers for metrics (see `screeps-integration-tests/metric-assertions`).

Constructor: `new MetricsAssert(metricsReport)`.

| Method                                                         | Purpose                                                           |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| `ma.hasSamples(entityType, entityId)`                          | At least one sample exists for the entity.                        |
| `ma.latestAtLeast(entityType, entityId, metricName, expected)` | Latest value ≥ `expected`.                                        |
| `ma.latestBelow(entityType, entityId, metricName, expected)`   | Latest value < `expected`.                                        |
| `ma.reached(entityType, entityId, metricName, expected)`       | Metric reached `expected` at least once over the entire series.   |
| `ma.monotonic(entityType, entityId, metricName)`               | Metric is monotonically non-decreasing (for cumulative counters). |

```javascript
const { MetricsAssert } = require('screeps-integration-tests/metric-assertions');
const ma = new MetricsAssert(report.metrics);
ma.hasSamples('rooms', 'W0N1');
ma.latestAtLeast('rooms', 'W0N1', 'rcl', 3);
ma.latestBelow('rooms', 'W0N1', 'rclProgress', 1_000_000);
ma.reached('rooms', 'W0N1', 'energyAvailable', 2000);
ma.monotonic('rooms', 'W0N1', 'rcl');
```

#### MetricsRegression

Comparison with a baseline report.

Constructor: `new MetricsRegression(baselineMetricsReport)`.

| Method                                                                | Purpose                       |
| --------------------------------------------------------------------- | ----------------------------- |
| `reg.compare(currentReport, entityType, entityId, metricName, opts?)` | Compare metric with baseline. |

**CompareOpts:**

| Field               | Type                                  | Default     | Description                                      |
| ------------------- | ------------------------------------- | ----------- | ------------------------------------------------ |
| `aggregator`        | `'average'\|'latest'\|'sum'\|'delta'` | `'average'` | How to aggregate series before comparison.       |
| `tolerance`         | `number`                              | `0`         | Absolute tolerance.                              |
| `relativeTolerance` | `number`                              | `0`         | Relative tolerance (fraction, e.g. `0.05` = 5%). |
| `direction`         | `'increase'\|'decrease'\|'both'`      | `'both'`    | Regression direction.                            |
| `window`            | `{startTick?, endTick?}`              | —           | Tick window for comparison.                      |

**CompareResult:**

| Field           | Type      | Description               |
| --------------- | --------- | ------------------------- |
| `passed`        | `boolean` | Test passed.              |
| `actual`        | `number`  | Current aggregated value. |
| `expected`      | `number`  | Baseline value.           |
| `delta`         | `number`  | `actual - expected`.      |
| `relativeDelta` | `number`  | `delta / abs(expected)`.  |

```javascript
const { MetricsReport, MetricsRegression } = require('screeps-integration-tests/metrics');
const baseline = MetricsReport.fromJSON(/* loaded baseline */);
const reg = new MetricsRegression(baseline);
const result = reg.compare(report.metrics, 'rooms', 'W0N1', 'energyAvailable', {
  aggregator: 'average',
  direction: 'decrease',
  tolerance: 500,
});
if (!result.passed) {
  console.error(`Regression: ${result.actual} vs baseline ${result.expected}`);
}
```

### Room metrics fields (`rooms`)

Collected by the observer every `metrics.every` ticks. Field names are used
in aggregation methods, assertions, and CSV export.

| Field                               | Type                      | Description                                                                                            |
| ----------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------ |
| `rcl`                               | `number`                  | Controller level (0–8).                                                                                |
| `rclProgress`                       | `number`                  | Progress to the next level.                                                                            |
| `energyAvailable`                   | `number`                  | Energy in spawns + extensions.                                                                         |
| `energyCapacity`                    | `number`                  | Total capacity of spawns and extensions.                                                               |
| `spawnCount`                        | `number`                  | Number of spawns in the room.                                                                          |
| `spawnHits`                         | `{name, hits, hitsMax}[]` | HP of each spawn.                                                                                      |
| `towerCount`                        | `number`                  | Number of towers.                                                                                      |
| `towerEnergy`                       | `number`                  | Total energy in towers.                                                                                |
| `towerCapacity`                     | `number`                  | Total capacity of towers.                                                                              |
| `extensionCount`                    | `number`                  | Number of extensions.                                                                                  |
| `creepCount`                        | `number`                  | Total number of creeps in the room.                                                                    |
| `creepsByRole`                      | `{[role]: count}`         | Creeps by role (from name: `role_N` → `role`).                                                         |
| `storageEnergy`                     | `number`                  | Energy in storage.                                                                                     |
| `containerEnergy`                   | `number`                  | Total energy in containers.                                                                            |
| `constructionSiteCount`             | `number`                  | Number of construction sites.                                                                          |
| `constructionSiteTotalLeftProgress` | `number`                  | Total progress left on all construction sites (`progressTotal - progress`).                            |
| `totalEnergy`                       | `number`                  | Total energy stored in all non-creep objects with a `store` (extensions, links, tombstones, ruins, …). |
| `totalHits`                         | `number`                  | Total HP of all room objects.                                                                          |

> `creepsByRole` in CSV expands into separate columns `creepsByRole.<role>`.

### Bot metrics fields (`bots`)

Collected every `metrics.every` ticks when `metrics.bots` is `true`. Series are
keyed by bot username. Values come from the `users` collection written by the
game engine each tick.

| Field      | Type     | Description                                         |
| ---------- | -------- | --------------------------------------------------- |
| `cpuUsage` | `number` | CPU used by the bot in the last tick.               |
| `bucket`   | `number` | CPU bucket (available CPU, capped at `CPU_BUCKET`). |
| `cpuLimit` | `number` | CPU limit per tick (default 100).                   |

## 9. onTick, events and registerEvent

### onTick

Called every tick **after** bot-tick execution, event log collection,
metrics and declarative events, but **before** the predicate check.

Signature: `async (world, tick) => void`, where `world` is the full
`WorldInstance`, `tick` is 0-based tick number.

```javascript
const world = await createWorld({
  // ...
  onTick: async (world, tick) => {
    if (tick === 50) {
      await world.spawnCreep(spec.invader(40, 40, { roomName: 'W0N1' }));
    }
    const mem = await world.readMemory('bot');
    if (mem.emergencyStop) {
      // predicate will trigger on the next step
    }
  },
});
```

### opts.events

Declarative events by tick. Processed before `onTick`.

```javascript
const world = await createWorld({
  // ...
  events: [
    { atTick: 10, action: 'spawnInvader', room: 'W0N1', params: { x: 40, y: 40 } },
    { atTick: 20, action: 'spawnCreep', room: 'W0N1', params: { x: 25, y: 25, userId: botId, name: 'Defender' } },
  ],
});
```

`EventSpec`:

| Field    | Type     | Description                                            |
| -------- | -------- | ------------------------------------------------------ |
| `atTick` | `number` | 0-based tick number                                    |
| `action` | `string` | Name of the registered handler                         |
| `params` | `Object` | Action parameters (e.g. `{ x, y, name }` for `spawn*`) |
| `room`   | `string` | Target room (passed to handler)                        |

### registerEvent

Registers a custom event handler.

```javascript
world.registerEvent('healAll', async (server, room, params) => {
  const { db } = server.common.storage;
  const creeps = await db['rooms.objects'].find({ room, type: 'creep' });
  for (const creep of creeps) {
    await db['rooms.objects'].update({ _id: creep._id }, { $set: { hits: creep.hitsMax } });
  }
});
```

Handler: `async (server, room, params) => void`.

Built-in events: `spawnInvader`, `spawnCreep`.

## 10. Direct database access

`world.server.common.storage.db` — Loki-style collections of the mockup server.

```javascript
const { db } = world.server.common.storage;

// All room objects
const objects = await db['rooms.objects'].find({ room: 'W0N1' });

// Only towers
const towers = await db['rooms.objects'].find({ room: 'W0N1', type: 'tower' });

// Single object
const controller = await db['rooms.objects'].findOne({ room: 'W0N1', type: 'controller' });
```

Use when the public API is insufficient.

## 11. report

`world.report` accumulates:

| Field         | Type            | Contents                                                                   |
| ------------- | --------------- | -------------------------------------------------------------------------- |
| `ticksRun`    | `number`        | Number of ticks executed                                                   |
| `errors`      | `string[]`      | Lines with `[ERROR]` or matching `ERROR_PATTERNS` (ReferenceError etc.)    |
| `warnings`    | `string[]`      | Lines with `[WARN]`                                                        |
| `logs`        | `string[]`      | Lines depending on `logLevel` (default `'all'`)                            |
| `events`      | `Object[]`      | Accumulated event-log entries with `tick`                                  |
| `finalRcl`    | `Object`        | `{ [roomName]: number }`                                                   |
| `finalMemory` | `Object`        | `{ [username]: Memory }`                                                   |
| `metrics`     | `MetricsReport` | Time-series storage. Getters: `m.rooms`, `m.colonies`, `m.bots`, `m.world` |
| `wallClockMs` | `number`        | Wall clock time of the run                                                 |
| `stopReason`  | `string`        | Stop reason (`maxTicks`, `predicate`, `signal`, ...)                       |

Parsing example:

```javascript
for (const line of world.report.errors) {
  if (line.includes('TypeError')) {
    throw new Error('Bot crashed with TypeError');
  }
}
```

> `errors`/`warnings`/`logs` are raw strings without tick binding. If you need
> per-tick information — use `report.events` or `onTick`.

> **`report` is strictly per-world.** A scenario may call `createWorld()`
> several times — each world gets its own report, and the object returned
> from `run()` is just the last world's one. Do not merge per-world data
> (errors, metrics, `finalMemory`) by hand: room names and tick numbers
> collide across worlds. Headline counters are aggregated automatically: the
> runner summary shows `N worlds, M ticks` (`totalTicks` / `totalWorlds` in
> the worker's final message) summed across all worlds of the scenario.

## 12. Profiling

```javascript
const world = await createWorld({
  // ...
  profiling: true,
});
```

Requirements:

1. The bot project has `screeps-profiler` installed:
   `npm install --save-dev screeps-profiler`
2. The bot's `main.js` is wrapped:

```javascript
const profiler = require('screeps-profiler');
profiler.enable();
module.exports.loop = profiler.wrap(function () {
  // bot logic
});
```

With `--profiling` the framework:

- tick 0 — initialization;
- tick 1 — arm profiling;
- tick 2+ — data collection;
- after the run — one extra tick for finalization.

CLI saves `report.profileCallgrind` to
`<profilesDir>/<scenario>-<username>-<timestamp>.callgrind`.

> See the [Profiler](https://github.com/screepers/screeps-profiler) repository

## 13. Timeout

Timeout is set **per scenario**:

- in config: `timeout: 30 * 60 * 1000` (default 30 min);
- in CLI: `--timeout N` (milliseconds).

If a scenario doesn't finish in time — the worker receives `SIGKILL`. There is no global timeout for
the entire run.

## 14. Core types

Below is a summary of key types. Full JSDoc definitions — in `src/lib/types.js`.

### RoomSpecInput

```typescript
{
    name: 'W0N1',
    roomFixture?: 'rcl3-stable' | object,
    roomOverrides?: { exclude, controller, structures, append, hostiles, creeps, terrain },
    controller?,           // inline
    sources?,
    structures?,
    creeps?,
    hostiles?,
    terrain?,              // custom terrain (walls, swamps, plains)
}
```

### TerrainSpec

Custom room terrain. Three auto-detected formats:

```typescript
TerrainSpec =
  | { walls: { x: number, y: number }[], swamps: { x: number, y: number }[] }  // positional
  | number[][]                                                                 // matrix 50×50 (0=plain, 1=WALL, 2=SWAMP)
  | (terrainMatrix: TerrainMatrix) => void                                     // callback
```

See [§1 Terrain](#terrain) for usage examples.

### BotInput

```typescript
{
    username: 'bot',
    rooms: 'W0N1',        // string | string[] — one or more rooms
    x?: 25, y?: 25,
    modules?: object,     // custom modules (default = from dist/)
    logLevel?: 'all'|'error'|'warn',
    profiling?: boolean,
}
```

### CreepSpecCanonical

Complete creep specification. Build it with `spec.creep()`, `spec.invader()`
or `spec.dummyTarget()` — they compute `body`, `hits`, `store` and
`storeCapacity` automatically.

For `world.spawnCreep()`, `roomName` is required (the world needs to know
which room to put the creep in).

```typescript
{
    x: number,
    y: number,
    roomName?: string,           // target room
    name?: string,               // generated if not set
    userId?: string,             // owner _id; fallback to first bot
    body?: BodyPart[],           // defaults to 3 WORK + 3 MOVE
    hits?: number,               // auto-sum of body if not set
    hitsMax?: number,
    store?: { [resource: string]: number },   // computed from CARRY parts
    storeCapacity?: number,                   // computed from CARRY parts
    storeCapacityResource?: { [resource: string]: number },
    id?: string,                 // explicit _id (for memory fixtures)
}
```

All examples in this doc use `spec.creep()`, `spec.invader()` or
`spec.dummyTarget()` which return a compatible `CreepSpecCanonical`.

### WorldReport

```typescript
{
    ticksRun: 50,
    finalRcl: { W0N1: 3, W0N2: 1 },
    errors: [],
    warnings: [],
    logs: [],
    events: [{ tick, event, objectId, ... }],
    finalMemory: { bot: { /* Memory */ } },
    wallClockMs: 1200,
    metrics: {
        rooms: { W0N1: [{ tick, rcl, energyAvailable, ... }] },
        colonies: {},
        bots: {},
        world: [],
    },
    stopReason: 'predicate',
}
```

### MetricsOpts

```typescript
{
    every?: number,       // sampling interval (0 = disabled, default 0)
    rooms?: boolean,      // collect room metrics (default true)
    colonies?: boolean,   // not yet supported — throws an error
    bots?: boolean,       // collect bot metrics (default false)
    world?: boolean,      // not yet supported — throws an error
}
```

### MetricEntityType

```typescript
type MetricEntityType = 'rooms' | 'colonies' | 'bots' | 'world';
```

### MetricsSample

```typescript
{
    tick: number,                      // tick number
    // ... arbitrary metric fields (rcl, energyAvailable, ...)
}
```

### RoomMetrics

Room metrics sample fields (without `tick`):

```typescript
{
    rcl: number,
    rclProgress: number,
    energyAvailable: number,
    energyCapacity: number,
    spawnCount: number,
    spawnHits: { name: string, hits: number, hitsMax: number }[],
    towerCount: number,
    towerEnergy: number,
    towerCapacity: number,
    extensionCount: number,
    creepCount: number,
    creepsByRole: { [role: string]: number },
    storageEnergy: number,
    containerEnergy: number,
    totalHits: number,
}
```

### CompareOpts (MetricsRegression)

```typescript
{
    aggregator?: 'average' | 'latest' | 'sum' | 'delta',  // default 'average'
    tolerance?: number,                                      // default 0
    relativeTolerance?: number,                              // default 0
    direction?: 'increase' | 'decrease' | 'both',           // default 'both'
    window?: { startTick?: number, endTick?: number },
}
```

### CompareResult (MetricsRegression)

```typescript
{
    passed: boolean,
    actual?: number,
    expected?: number,
    delta?: number,
    relativeDelta?: number,
}
```

## 15. World helpers

Methods available on `WorldInstance`. Work directly with Screeps DB `db['rooms.objects']`
and bot runtime. Provided by `createWorldHelpers()` factory; exposed on `world` via spread.

### Controller

| Method                                       | Description                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| `world.setTicksToDowngrade(roomName, ticks)` | Set `downgradeTime = gameTime + ticks`. `ticks >= 0` or `null` to reset. |

```javascript
await world.setTicksToDowngrade('W0N1', 4000);
await world.setTicksToDowngrade('W0N1', null); // reset timer
```

### Structures

| Method                                          | Description                                                            |
| ----------------------------------------------- | ---------------------------------------------------------------------- |
| `world.setHitsStructure(idOrObject, hits)`      | Set HP. `hits >= 0`, clamped to `hitsMax`.                             |
| `world.damageHitsStructure(idOrObject, amount)` | Subtract `amount` from HP (not below 0).                               |
| `world.deleteStructure(idOrObject)`             | Delete structure from `rooms.objects` directly (no event log).         |
| `world.createStructure(spec)`                   | Create a structure from a spec object. `userId` defaults to first bot. |

The `idOrObject` argument can be:

- a string (`_id`);
- an object with `_id` or `id` field (e.g., a document from `world.find`).

```javascript
const wallId = await world.createStructure(spec.wall(10, 20, { roomName: 'W0N1', hits: 500000 }));
await world.damageHitsStructure(wallId, 100);
await world.damageHitsStructure({ id: wallId }, 50);
await world.setHitsStructure(wallId, 2000);

// direct deletion
await world.deleteStructure(wallId);
```

### Creeps

| Method                   | Description                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| `world.spawnCreep(spec)` | Create a creep. `roomName` required (see `CreepSpecCanonical` §14). `userId` defaults to first bot. |

```javascript
const creepId = await world.spawnCreep(spec.creep(25, 25, { roomName: 'W0N1', name: 'Harvester1' }));
const invaderId = await world.spawnCreep(spec.invader(40, 40, { roomName: 'W0N1' }));
const dummyId = await world.spawnCreep(spec.dummyTarget(10, 10, { roomName: 'W0N1' }));
```

### Room queries

| Method                   | Description                                          |
| ------------------------ | ---------------------------------------------------- |
| `world.getRcl(roomName)` | Read the current RCL of a room (0 if no controller). |

```javascript
const rcl = await world.getRcl('W0N1');
```

### Event log

| Method                 | Description                                  |
| ---------------------- | -------------------------------------------- |
| `world.eventLog(room)` | Event log for the room for the current tick. |

See [Event log](#event-log) section for usage examples.

### Bot memory & execution

| Method                               | Description                                                       |
| ------------------------------------ | ----------------------------------------------------------------- |
| `world.readMemory(username?)`        | Read bot Memory. If `username` omitted — the only bot.            |
| `world.writeMemory(username, patch)` | Deep-merge `patch` into bot Memory.                               |
| `world.exec(code, username?)`        | Execute JS code in bot context. If `username` omitted — only bot. |
| `world.evalInBot(code, username?)`   | Evaluate JS code in bot context and resolve with the result.      |

`writeMemory` merges patch over current memory: plain objects are merged recursively,
arrays/primitives are replaced, `undefined` does not overwrite existing values.

```javascript
const memory = await world.readMemory('bot');
await world.writeMemory('bot', { test: { enabled: true } });
await world.exec('Game.spawns["Spawn1"].spawnCreep([WORK, CARRY, MOVE], "Harvester1");');
```

`evalInBot` is `exec` + result transport: it runs code in the bot's sandbox and
returns the result back to the test. The code runs on the **next server tick**,
so create the promise first, then tick the world, then await:

```javascript
const promise = world.evalInBot('Game.time');
await world.tick(1);
const gameTime = await promise; // number — data from the sandbox
```

Extract live game state the test doesn't know upfront, using the bot's own
logic (Game objects, find, Memory…):

```javascript
const promise = world.evalInBot('Game.rooms.W0N1.controller.level');
await world.tick(1);
const level = await promise; // 1

const p = world.evalInBot('JSON.stringify(Game.rooms.W0N1.find(FIND_MY_CREEPS).map(c => c.pos))');
await world.tick(1);
const creeps = await p; // array of creep positions
```

The engine serializes console results to strings, so `evalInBot` tries
`JSON.parse` (returns the parsed value, otherwise the raw string). Note that a
result string that is itself valid JSON (e.g. `'123'`, `'true'`) is coerced to
the parsed value; use `String(...)` in the expression if you need it back as a
string. To transport objects/arrays back, use `JSON.stringify(...)` in the
expression. If the expression throws, the promise rejects with the actual
error. If it returns a value that cannot be transported (circular object,
BigInt…), the promise rejects with a hint to use `JSON.stringify(...)`. If no
result arrives within 10s, the promise rejects with a hint to call
`world.tick(n)` after `evalInBot`.

### Bot ID

| Method              | Description                                                              |
| ------------------- | ------------------------------------------------------------------------ |
| `world.botId(bot?)` | Bot `_id` by username (string), index (number), or the only bot (unset). |

```javascript
const defaultId = world.botId(); // first (only) bot
const byName = world.botId('botA'); // by username
const byIndex = world.botId(0); // first bot by index
```

### Object search

Universal methods instead of direct access to `db['rooms.objects'].find(...)`.

| Method                        | Purpose                                            |
| ----------------------------- | -------------------------------------------------- |
| `world.find(query)`           | Array of documents (with field `id` = `_id`).      |
| `world.findOne(query, opts?)` | First document or `null`. `opts.index` — Nth item. |
| `world.findIds(query)`        | Array of `_id`.                                    |
| `world.findId(query, opts?)`  | `_id` of first or `null`. `opts.index` — Nth.      |

`query` fields:

- `room`, `type`, `name`, `x`, `y` — as in DB.
- `userId` — automatically mapped to DB field `user`.
- `id` — mapped to `_id`.

```javascript
const { STRUCTURE_TOWER } = require('screeps-integration-tests/constants');

// All towers in the room
const towers = await world.find({ room: 'W0N1', type: STRUCTURE_TOWER });

// First tower
const tower = await world.findOne({ room: 'W0N1', type: STRUCTURE_TOWER });

// _id of the first tower
const towerId = await world.findId({ room: 'W0N1', type: STRUCTURE_TOWER });

// _id of the first source (index=0)
const sourceId = await world.findId({ room: 'W0N1', type: 'source' }, { index: 0 });
```

## Related documents

- [GETTING-STARTED.md](./GETTING-STARTED.md) — quick start
- [FIXTURES-GUIDE.md](./FIXTURES-GUIDE.md) — fixtures in detail
- [EXAMPLES.md](./EXAMPLES.md) — reference scenarios
- [MULTI-ROOM-GUIDE.md](./MULTI-ROOM-GUIDE.md) — multi-room + multi-bot
- [INTEGRATION-TESTS.md](./INTEGRATION-TESTS.md) — architecture
