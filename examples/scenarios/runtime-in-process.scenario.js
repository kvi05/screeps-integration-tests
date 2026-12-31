'use strict';

const assert = require('node:assert/strict');
const { createWorld, spec } = require('screeps-integration-tests');
const { readSnapshot } = require('screeps-integration-tests/snapshot');
const { EVENT_HARVEST } = require('screeps-integration-tests/events');
const { collectFullDump } = require('../../src/tools/viewer/dbDump');
const { createStorageAdapter } = require('../../src/lib/runtime/storageAdapter');

const ROOMS = ['W0N1', 'W0N2'];
const WORKER_BODY = [
    { type: 'work', hits: 100 },
    { type: 'carry', hits: 100 },
    { type: 'move', hits: 100 },
];
const BOT_CODE = `
module.exports.loop = function () {
    const phase = Memory.phase;
    if (!phase || Memory.lastPhase === phase) return;
    const creep = Object.values(Game.creeps)[0];
    if (!creep) return;
    if (phase <= 2) creep.harvest(creep.pos.findClosestByRange(FIND_SOURCES));
    else creep.suicide();
    Memory.lastPhase = phase;
};
`;

function roomSpecs() {
    return ROOMS.map((name) => ({
        name,
        controller: spec.controller({ level: 1 }),
        sources: [spec.source(15, 15)],
    }));
}

function botSpecs() {
    return ROOMS.map((room, i) => ({
        username: `bot${i}`,
        rooms: room,
        modules: { main: BOT_CODE },
    }));
}

async function makeWorld(engineInProcess, extra = {}) {
    const world = await createWorld({
        rooms: roomSpecs(),
        bots: botSpecs(),
        ticks: 0,
        logLevel: 'error',
        ...extra,
        optimizations: { engineInProcess },
    });
    try {
        // Restored snapshots already contain these creeps. Only materialize
        // them in the source world, before its snapshot is captured.
        if (!extra.snapshot) {
            for (const [i, room] of ROOMS.entries()) {
                await world.spawnCreep(
                    spec.creep(14, 14, {
                        roomName: room,
                        name: `worker${i}`,
                        userId: world.botId(`bot${i}`),
                        body: WORKER_BODY,
                    }),
                );
            }
        }
    } catch (error) {
        await world.dispose();
        throw error;
    }
    return world;
}

async function tickPhase(world, phase) {
    for (let i = 0; i < ROOMS.length; i++) await world.writeMemory(`bot${i}`, { phase });
    await world.tick();
}

async function normalizedResult(world, names) {
    const objects = await world.find({});

    const state = objects
        .map((object) => ({
            room: object.room,
            type: object.type,
            name: object.name ?? null,
            x: object.x ?? null,
            y: object.y ?? null,
            hits: object.hits ?? null,
            energy: object.energy ?? null,
            store: object.store ?? null,
            level: object.level ?? null,
            owner: object.user ? (names.get(object.user) ?? 'owned') : null,
        }))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const events = (world.report.events || []).map((event) => ({
        tick: event.tick,
        event: event.event,
        objectId: names.get(event.objectId) ?? null,
        data: {
            ...event.data,
            ...(event.data?.targetId && { targetId: names.get(event.data.targetId) }),
        },
    }));
    const memory = {};
    for (let i = 0; i < ROOMS.length; i++) memory[`bot${i}`] = await world.readMemory(`bot${i}`);
    const rooms = ROOMS.map((room) => ({ room, ticks: world.rooms[room].ticks, events: world.rooms[room].events }));
    return { state, events, memory, rooms, finalRcl: world.report.finalRcl };
}

async function run(opts = {}) {
    // Take one public-format snapshot after a deterministic two-room setup.
    const sourceWorld = await makeWorld(false, opts);
    let snapshot;
    try {
        await sourceWorld.tick(2);
        snapshot = await collectFullDump(
            createStorageAdapter(sourceWorld.server),
            sourceWorld.bots,
            sourceWorld.rooms,
            __filename,
        );
    } finally {
        await sourceWorld.dispose();
    }
    readSnapshot(snapshot);

    // Replay the same snapshot with both engine paths and compare game-visible
    // state, event logs and bot Memory after the same phase sequence.
    const results = [];
    for (const engineInProcess of [false, true]) {
        const world = await makeWorld(engineInProcess, { ...opts, snapshot });
        try {
            const names = new Map();
            for (const [i, room] of ROOMS.entries()) {
                names.set(world.botId(`bot${i}`), `bot${i}`);
                const source = await world.findOne({ type: 'source', room });
                assert.ok(source, `snapshot restores ${room}:source`);
                names.set(source.id, `${room}:source`);
                const worker = await world.findOne({ type: 'creep', name: `worker${i}`, room });
                assert.ok(worker, `snapshot restores ${room}:worker${i}`);
                names.set(worker.id, `${room}:worker${i}`);
            }
            // Let restored rooms complete one no-op step before comparing the
            // same scripted actions. This avoids measuring activation timing.
            await world.tick();
            for (const phase of [1, 2, 3]) await tickPhase(world, phase);
            results.push(await normalizedResult(world, names));
        } finally {
            await world.dispose();
        }
    }
    assert.deepStrictEqual(
        results[1],
        results[0],
        `restored in-process and legacy worlds have identical state, events and Memory\n` +
            `legacy=${JSON.stringify(results[0])}\nin-process=${JSON.stringify(results[1])}`,
    );
    for (const room of ROOMS) {
        assert.ok(
            results[0].events.some(
                (event) => event.event === EVENT_HARVEST && event.data.targetId === `${room}:source`,
            ),
            `fixture records harvest events for ${room}`,
        );
    }

    // Two worlds in one worker must own separate in-process engine sessions.
    const left = await makeWorld(true, opts);
    let right;
    try {
        right = await makeWorld(true, opts);
        assert.notStrictEqual(left.server, right.server, 'worlds own separate servers');
        assert.ok(left.server.processes.engine_session, 'left server owns its in-process engine session');
        assert.ok(right.server.processes.engine_session, 'right server owns its in-process engine session');
        assert.notStrictEqual(left.server.processes.engine_session.pid, right.server.processes.engine_session.pid);
        assert.notStrictEqual(left.server.getOpts().port, right.server.getOpts().port);
        await Promise.all([left.tick(1), right.tick(1)]);
        assert.strictEqual(left.report.ticksRun, 1);
        assert.strictEqual(right.report.ticksRun, 1);
    } finally {
        await Promise.all([left.dispose(), right?.dispose()].filter(Boolean));
    }

    console.log('PASS: runtime-in-process (snapshot parity + simultaneous worlds)');
    return {};
}

module.exports = { run };
