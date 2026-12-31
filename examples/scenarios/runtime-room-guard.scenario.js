'use strict';

const assert = require('node:assert');
const { createWorld, spec } = require('screeps-integration-tests');
const { assertNoErrors } = require('screeps-integration-tests/assertions');
const { collectFullDump } = require('../../src/tools/viewer/dbDump');
const { createStorageAdapter } = require('../../src/lib/runtime/storageAdapter');

const START = 'W0N1';
const BOT = 'bot';
const MAIN = [
    'let calls = 0;',
    'module.exports.loop = function () {',
    '    Memory.calls = ++calls;',
    '    const target = Memory.target;',
    '    Memory.exits = Game.map.describeExits("W0N1");',
    '    Memory.reverse = Game.map.describeExits(target);',
    '    Memory.route = Game.map.findRoute("W0N1", target);',
    '    Memory.time = Game.time;',
    '};',
].join('\n');

function rooms(target) {
    return [
        {
            name: START,
            controller: spec.controller({ level: 1 }),
            sources: [spec.source(15, 15)],
            structures: [spec.spawn(25, 25)],
        },
        { name: target, controller: spec.controller({ level: 1 }), sources: [spec.source(20, 20)] },
    ];
}

async function checkTick(world, target, direction, reverse, expectedTime, calls = 1) {
    await world.tick(1);
    const memory = await world.readMemory(BOT);
    assert.strictEqual(memory.time, expectedTime);
    assert.strictEqual(memory.calls, calls);
    assert.deepStrictEqual(memory.exits, { [direction]: target });
    assert.deepStrictEqual(memory.reverse, { [reverse]: START });
    assert.deepStrictEqual(memory.route, [{ exit: direction, room: target }]);
    assertNoErrors(world.report);
}

/**
 * Check the first map read, restoration and a subsequent independent topology.
 *
 * @param {Object} [opts] Scenario options
 * @returns {Promise<Object>} Scenario result
 */
async function run(opts = {}) {
    const options = {
        ...opts,
        optimizations: { ...opts.optimizations, engineRoomGuard: true },
        bots: [{ username: BOT, rooms: START, modules: { main: MAIN } }],
        logLevel: 'error',
    };
    let snapshot;
    const first = await createWorld({
        ...options,
        rooms: rooms('W0N2'),
        memoryOverrides: { target: 'W0N2' },
        ticks: 1,
    });
    try {
        await checkTick(first, 'W0N2', 1, 5, 1);
        snapshot = await collectFullDump(createStorageAdapter(first.server), first.bots, first.rooms, __filename);
    } finally {
        await first.dispose();
    }

    const restored = await createWorld({
        ...options,
        snapshot,
        ticks: snapshot.env.gameTime + 1,
    });
    try {
        await checkTick(restored, 'W0N2', 1, 5, snapshot.env.gameTime);
    } finally {
        await restored.dispose();
    }

    const next = await createWorld({
        ...options,
        rooms: rooms('W1N1'),
        memoryOverrides: { target: 'W1N1' },
        ticks: 2,
    });
    try {
        // The mock server rewrites this list at the end of each tick.
        const { env } = createStorageAdapter(next.server);
        await env.del(env.keys.ACCESSIBLE_ROOMS);
        await next.tick(1);
        const fallback = await next.readMemory(BOT);
        assert.strictEqual(fallback.time, 1);
        assert.strictEqual(fallback.exits, null);
        assert.strictEqual(fallback.route, -2); // ERR_NO_PATH
        assertNoErrors(next.report);
        await checkTick(next, 'W1N1', 7, 3, 2, 2);
    } finally {
        await next.dispose();
    }
    return {};
}

module.exports = { run };
