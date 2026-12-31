'use strict';

/** Deterministic game inputs shared by raw-engine and SIT benchmark modes. */
const fs = require('node:fs');
const path = require('node:path');
const spec = require('../../src/lib/builders/spec');
const { EVENT_HARVEST, readEventLog } = require('../../src/lib/observers/eventLog');

const IDS = Object.freeze([
    'simple-1room',
    'simple-25rooms',
    'viewer-100objects-1room',
    'synthetic-1room',
    'synthetic-25rooms',
    'dense-25rooms',
    'code-cache-small',
    'code-cache-large',
    'code-cache-multi',
    'rpc-v8-small',
    'rpc-v8-dense',
]);
const SYNTHETIC_BYTES = 1024 * 1024;
const CODE_CACHE_LARGE_BYTES = 1536 * 1024;

function roomName(index) {
    return `W${Math.floor(index / 10)}N${index % 10}`;
}

function simpleBundle() {
    return ["'use strict';", 'module.exports.loop = function () { Memory.benchmarkTick = Game.time; };'].join('\n');
}

function denseBundle() {
    return [
        "'use strict';",
        'module.exports.loop = function () {',
        '  for (const creep of Object.values(Game.creeps)) {',
        '    const source = creep.pos.findClosestByRange(FIND_SOURCES);',
        '    if (source) creep.harvest(source);',
        '  }',
        '  Memory.benchmarkTick = Game.time;',
        '};',
    ].join('\n');
}

function syntheticParts(dense = false) {
    return {
        header: ["'use strict';", "const BENCHMARK_PAYLOAD = '"].join('\n'),
        footer: [
            "';",
            'module.exports.loop = function () {',
            ...(dense
                ? [
                      '  for (const creep of Object.values(Game.creeps)) {',
                      '    const source = creep.pos.findClosestByRange(FIND_SOURCES);',
                      '    if (source) creep.harvest(source);',
                      '  }',
                  ]
                : []),
            '  Memory.benchmarkTick = Game.time;',
            '  Memory.benchmarkPayloadBytes = BENCHMARK_PAYLOAD.length;',
            '};',
        ].join('\n'),
    };
}

function syntheticBundle(bytes = SYNTHETIC_BYTES, dense = false) {
    const { header, footer } = syntheticParts(dense);
    return header + 'x'.repeat(bytes - Buffer.byteLength(header) - Buffer.byteLength(footer)) + footer;
}

function paddedModule(bytes) {
    const header = "'use strict';\n/* benchmark RPC payload\n";
    const footer = '\n*/\nmodule.exports = {};';
    if (bytes <= Buffer.byteLength(header) + Buffer.byteLength(footer)) {
        throw new RangeError('RPC payload module is too small');
    }
    return header + 'x'.repeat(bytes - Buffer.byteLength(header) - Buffer.byteLength(footer)) + footer;
}

function makeRoom(name, dense, extraRoadCount = 0) {
    const room = {
        name,
        controller: spec.controller({ level: 4 }),
        sources: [spec.source(15, 15, { roomName: name }), spec.source(35, 35, { roomName: name })],
        structures: [spec.spawn(25, 25, { roomName: name, name: `spawn-${name}` })],
    };
    if (dense) {
        room.structures.push(
            ...Array.from({ length: 20 }, (_, i) =>
                spec.road(3 + (i % 10) * 4, 5 + Math.floor(i / 10) * 8, { roomName: name }),
            ),
            ...Array.from({ length: 8 }, (_, i) =>
                spec.extension(6 + (i % 4) * 8, 24 + Math.floor(i / 4) * 5, { roomName: name }),
            ),
        );
        room.creeps = Array.from({ length: 6 }, (_, i) =>
            spec.creep(i < 3 ? 15 + i : 35 + (i - 3), i < 3 ? 16 : 36, {
                roomName: name,
                name: `worker-${name}-${i}`,
                body: [
                    { type: 'work', hits: 100 },
                    { type: 'carry', hits: 100 },
                    { type: 'move', hits: 100 },
                ],
            }),
        );
    }
    if (extraRoadCount) {
        room.structures.push(
            ...Array.from({ length: extraRoadCount }, (_, i) =>
                spec.road(2 + (i % 12) * 4, 1 + Math.floor(i / 12) * 6, { roomName: name }),
            ),
        );
    }
    return room;
}

function getAdapter(world) {
    if (world.adapter) return world.adapter;
    if (world.server?.common?.storage)
        return require('../../src/lib/runtime/storageAdapter').createStorageAdapter(world.server);
    throw new TypeError('world must expose adapter or server.common.storage');
}

/** Read the engine's current gameTime from a raw server wrapper or SIT world. */
async function readGameTime(world) {
    const { env } = getAdapter(world);
    if (!env.keys.GAMETIME || typeof env.get !== 'function') {
        throw new Error('world adapter does not expose the GAMETIME environment key');
    }
    const raw = await env.get(env.keys.GAMETIME);
    const value = Number(raw);
    if (raw === null || raw === undefined || raw === '' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error('world GAMETIME is missing or invalid');
    }
    return value;
}

/**
 * Read stable, non-private observations suitable for a raw-engine/SIT comparison.
 * IDs, ownership IDs, Memory contents and local paths are deliberately omitted.
 * @param {Object} world raw wrapper or SIT world
 */
async function readTick(world) {
    const adapter = getAdapter(world);
    const names = Object.keys(world.rooms || {}).sort();
    const activeNames =
        typeof adapter.env.smembers === 'function'
            ? (await adapter.env.smembers(adapter.env.keys.ACTIVE_ROOMS)).slice().sort()
            : names;
    const objectsByRoom = {};
    const eventCounts = {};
    for (const name of names) {
        const objects = await adapter.db['rooms.objects'].find({ room: name });
        const counts = {};
        for (const object of objects) counts[object.type] = (counts[object.type] || 0) + 1;
        objectsByRoom[name] = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
        const events = await readEventLog(adapter, name);
        for (const event of events) {
            const key = String(event.event);
            eventCounts[key] = (eventCounts[key] || 0) + 1;
        }
    }
    return {
        rooms: names.length,
        activeRooms: activeNames.length,
        objectsByRoom,
        eventCounts: Object.fromEntries(Object.entries(eventCounts).sort(([a], [b]) => a.localeCompare(b))),
    };
}

/**
 * Build a deterministic workload. `bundlePath` is intentionally explicit;
 * its contents are used locally and only their byte count is returned.
 * @param {{workload:string,bundlePath?:string}} options
 * @returns {{worldOptions:Object,inputs:Object,readTick:typeof readTick,readGameTime:typeof readGameTime,validate:Function}}
 */
function buildWorkload({ workload, bundlePath }) {
    if (!IDS.includes(workload)) throw new Error(`Unknown workload '${workload}'. Choose: ${IDS.join(', ')}`);
    const roomCount =
        workload.endsWith('1room') ||
        workload === 'code-cache-small' ||
        workload === 'code-cache-large' ||
        workload === 'rpc-v8-small'
            ? 1
            : 25;
    const dense = workload === 'dense-25rooms' || workload === 'code-cache-multi' || workload === 'rpc-v8-dense';
    const viewerRoadCount = workload === 'viewer-100objects-1room' ? 96 : 0;
    const synthetic = workload.startsWith('synthetic-') || workload === 'code-cache-large';
    const rpcDense = workload === 'rpc-v8-dense';
    const codeCacheMulti = workload === 'code-cache-multi';
    const syntheticBytes = workload === 'code-cache-large' ? CODE_CACHE_LARGE_BYTES : SYNTHETIC_BYTES;
    const code = bundlePath
        ? fs.readFileSync(path.resolve(bundlePath), 'utf8')
        : synthetic
          ? syntheticBundle(syntheticBytes, dense)
          : dense
            ? denseBundle()
            : simpleBundle();
    const modules = { main: code };
    if (rpcDense) modules['rpc-payload'] = paddedModule(CODE_CACHE_LARGE_BYTES - Buffer.byteLength(code));
    const bundleBytes = Object.values(modules).reduce((sum, module) => sum + Buffer.byteLength(module), 0);
    const { header, footer } = syntheticParts(dense && synthetic);
    const rooms = Array.from({ length: roomCount }, (_, i) => roomName(i));
    const botCount = dense || codeCacheMulti ? 4 : 1;
    const bots = Array.from({ length: botCount }, (_, i) => ({
        username: `benchmark-${i + 1}`,
        rooms: rooms.filter((_room, roomIndex) => roomIndex % botCount === i),
        modules: { ...modules },
    }));
    const worldOptions = {
        rooms: rooms.map((name) => makeRoom(name, dense, viewerRoadCount)),
        bots,
        logLevel: 'error',
        metrics: false,
    };
    const inputs = {
        workload,
        roomCount,
        botCount,
        dense,
        bundleBytes,
        syntheticPayloadBytes:
            synthetic && !bundlePath ? syntheticBytes - Buffer.byteLength(header) - Buffer.byteLength(footer) : null,
        localBundle: Boolean(bundlePath),
        objectCounts: {
            rooms: roomCount,
            structuresPerRoom: dense ? 29 : 1 + viewerRoadCount,
            additionalRoadsPerRoom: dense ? 20 : viewerRoadCount,
            creepsPerRoom: dense ? 6 : 0,
            sourcesPerRoom: 2,
            total: dense ? roomCount * 38 : roomCount * (4 + viewerRoadCount),
        },
    };

    async function validate(world, expectedTicks, startingGameTime) {
        if (!Number.isInteger(expectedTicks) || expectedTicks < 0)
            throw new TypeError('expectedTicks must be a non-negative integer');
        const names = Object.keys(world.rooms || {}).sort();
        if (names.length !== roomCount) throw new Error(`Expected ${roomCount} active rooms; found ${names.length}`);
        if (world.report && Number.isInteger(world.report.ticksRun) && world.report.ticksRun !== expectedTicks) {
            throw new Error(`Expected ${expectedTicks} completed ticks; found ${world.report.ticksRun}`);
        }
        const adapter = getAdapter(world);
        if (!adapter.env.keys.ACTIVE_ROOMS || typeof adapter.env.smembers !== 'function') {
            throw new Error('world adapter does not expose ACTIVE_ROOMS via env.smembers');
        }
        const activeNames = (await adapter.env.smembers(adapter.env.keys.ACTIVE_ROOMS)).slice().sort();
        if (activeNames.length !== roomCount || names.some((name, i) => activeNames[i] !== name))
            throw new Error(`Expected ${roomCount} ACTIVE_ROOMS entries; found ${activeNames.length}`);
        const finalGameTime = await readGameTime(world);
        if (Number.isFinite(startingGameTime) && finalGameTime !== startingGameTime + expectedTicks) {
            throw new Error(`Expected gameTime ${startingGameTime + expectedTicks}; found ${finalGameTime}`);
        }
        let memoryTickChecked = false;
        if (!bundlePath && expectedTicks > 0) {
            const usernames = Object.keys(world.bots || {}).sort();
            if (usernames.length !== botCount)
                throw new Error(`Expected ${botCount} benchmark bots; found ${usernames.length}`);
            for (const username of usernames) {
                const bot = world.bots[username];
                let memory;
                if (typeof world.readMemory === 'function') {
                    memory = await world.readMemory(username);
                } else if (bot?.id && adapter.env.keys.MEMORY) {
                    const raw = await adapter.env.get(adapter.env.keys.MEMORY + bot.id);
                    memory = raw ? JSON.parse(raw) : {};
                }
                if (!memory) throw new Error(`Could not read benchmark Memory for ${username}`);
                const expectedMemoryTick = finalGameTime - 1;
                if (memory.benchmarkTick !== expectedMemoryTick) {
                    throw new Error(`Benchmark Memory tick mismatch for ${username} (expected ${expectedMemoryTick})`);
                }
                if (synthetic && memory.benchmarkPayloadBytes !== inputs.syntheticPayloadBytes) {
                    throw new Error(`Synthetic benchmark payload mismatch for ${username}`);
                }
            }
            memoryTickChecked = true;
        }
        if (bundlePath) {
            return {
                valid: true,
                completedTicks: world.report?.ticksRun ?? expectedTicks,
                activeRooms: activeNames.length,
                gameTimeChecked: Number.isFinite(startingGameTime),
                memoryTickChecked: false,
            };
        }
        const observation = await readTick(world);
        const expectedTypes = {
            controller: 1,
            source: 2,
            spawn: 1,
            ...(dense ? { road: 20, extension: 8, creep: 6 } : viewerRoadCount ? { road: viewerRoadCount } : {}),
        };
        for (const room of names) {
            const actual = observation.objectsByRoom[room] || {};
            for (const [type, count] of Object.entries(expectedTypes)) {
                if (actual[type] !== count) {
                    throw new Error(`Room ${room} expected ${count} ${type} objects; found ${actual[type] || 0}`);
                }
            }
        }
        if (
            dense &&
            expectedTicks > 0 &&
            !observation.eventCounts[EVENT_HARVEST] &&
            !world.report?.events?.some(({ event }) => event === EVENT_HARVEST)
        ) {
            throw new Error('Dense workload produced no harvest events');
        }
        const observedEvents = Object.values(observation.eventCounts).reduce((sum, count) => sum + count, 0);
        return {
            valid: true,
            completedTicks: world.report?.ticksRun ?? expectedTicks,
            activeRooms: activeNames.length,
            gameTimeChecked: Number.isFinite(finalGameTime) && Number.isFinite(startingGameTime),
            memoryTickChecked,
            eventCount: world.report?.events?.length || observedEvents,
            observation,
        };
    }
    return { worldOptions, inputs, readTick, readGameTime, validate };
}

module.exports = { IDS, buildWorkload, readGameTime };
