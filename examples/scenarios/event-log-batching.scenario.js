'use strict';

const assert = require('node:assert/strict');
const { createWorld, spec } = require('screeps-integration-tests');
const { EVENT_HARVEST, EVENT_OBJECT_DESTROYED } = require('screeps-integration-tests/events');

const ROOMS = ['W0N1', 'W0N2'];
const BOT_CODE = `
module.exports.loop = function () {
    const phase = Memory.phase;
    if (!phase || Memory.lastPhase === phase) return;
    const creep = Object.values(Game.creeps)[0];
    if (!creep) return;
    if (phase <= 2) {
        creep.harvest(creep.pos.findClosestByRange(FIND_SOURCES));
    } else {
        creep.suicide();
    }
    Memory.lastPhase = phase;
};
`;

async function collect(batchEventLogs, opts) {
    const world = await createWorld({
        ...opts,
        rooms: ROOMS.map((name) => ({
            name,
            controller: spec.controller({ level: 1 }),
            sources: [spec.source(15, 15)],
        })),
        bots: ROOMS.map((room, i) => ({
            username: `bot${i}`,
            rooms: room,
            modules: { main: BOT_CODE },
        })),
        ticks: 7,
        logLevel: 'error',
        optimizations: { ...opts.optimizations, batchEventLogs },
    });

    try {
        // Map generated IDs to their roles so independently created worlds can be compared.
        const names = new Map();
        for (const [i, room] of ROOMS.entries()) {
            const owner = world.botId(`bot${i}`);
            names.set(owner, `bot${i}`);
            names.set(world.rooms[room].ids.sourceIds[0], `${room}:source`);
            const id = await world.spawnCreep(
                spec.creep(14, 14, {
                    roomName: room,
                    name: `worker${i}`,
                    userId: owner,
                    body: [
                        { type: 'work', hits: 100 },
                        { type: 'carry', hits: 100 },
                        { type: 'move', hits: 100 },
                    ],
                }),
            );
            names.set(id, `${room}:worker`);
        }

        const expected = [];
        for (let tick = 0; tick < 7; tick++) {
            if (tick >= 3 && tick <= 5) {
                for (const i of ROOMS.keys()) await world.writeMemory('bot' + i, { phase: tick - 2 });
            }
            await world.tick();
            for (const room of ROOMS) {
                const log = await world.getEventLog(room);
                expected.push(...log.map((event) => ({ tick, ...event })));
            }
        }
        assert.deepEqual(world.report.events, expected, 'report follows each room log in tick order');
        assert.deepEqual(world.report.frameworkWarnings, []);

        const normalize = (value) => {
            if (typeof value === 'string') return names.get(value) ?? value;
            if (Array.isArray(value)) return value.map(normalize);
            if (value && typeof value === 'object') {
                return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
            }
            return value;
        };
        const events = normalize(world.report.events);
        const counters = {};
        for (const [i, room] of ROOMS.entries()) {
            const worker = `${room}:worker`;
            const harvests = events.filter((event) => event.event === EVENT_HARVEST && event.objectId === worker);
            const destroyed = events.filter(
                (event) => event.event === EVENT_OBJECT_DESTROYED && event.objectId === worker,
            );
            assert.deepEqual(
                harvests.map((event) => event.tick),
                [3, 4],
                JSON.stringify(events),
            );
            assert.deepEqual(
                destroyed.map((event) => event.tick),
                [5],
            );
            const workerId = [...names].find(([, name]) => name === worker)[0];
            assert.equal(world.report.objectOwners[workerId], world.botId(`bot${i}`), 'destroyed worker retains owner');
            counters[room] = { ticks: world.rooms[room].ticks, events: world.rooms[room].events };
            assert.equal(counters[room].ticks, 7);
            assert.equal(counters[room].events, harvests.length + destroyed.length);
        }
        return { events, counters };
    } finally {
        await world.dispose();
    }
}

async function run(opts = {}) {
    const individual = await collect(false, opts);
    const batched = await collect(true, opts);
    assert.deepEqual(batched, individual, 'batch and individual reads produce the same observations');
    console.log('PASS: event-log-batching');
    return {};
}

module.exports = { run };
