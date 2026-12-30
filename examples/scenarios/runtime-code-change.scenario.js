'use strict';

const assert = require('node:assert');
const { createWorld, spec } = require('screeps-integration-tests');
const { createStorageAdapter } = require('../../src/lib/runtime/storageAdapter');

const ROOM = 'W0N1';
const USERNAME = 'code-change-bot';

function mainCode(version, body) {
    return [
        "'use strict';",
        'module.exports.loop = function () {',
        `    Memory.version = '${version}';`,
        `    ${body}`,
        '};',
    ].join('\n');
}

const ROOM_SPEC = {
    name: ROOM,
    controller: spec.controller({ level: 1 }),
    sources: [spec.source(15, 15)],
    structures: [spec.spawn(25, 25)],
};

/**
 * End-to-end active code replacement: the next tick runs the new modules,
 * existing Memory survives, and a later world starts with its own code and
 * empty Memory. Code is updated through the local mock storage boundary used
 * by the development harness. A higher timestamp triggers the driver's usual
 * isolate replacement.
 *
 * Run: npm run test:integration -- --only runtime-code-change
 *
 * @param {Object} [opts]
 * @returns {Promise<Object>}
 */
async function run(opts = {}) {
    const worldOptions = {
        rooms: [ROOM_SPEC],
        ticks: 0,
        logLevel: 'error',
        ...opts,
        optimizations: { ...opts.optimizations, engineCodeCache: true },
    };
    const world = await createWorld({
        ...worldOptions,
        bots: [
            {
                username: USERNAME,
                rooms: ROOM,
                modules: { main: mainCode('old', 'Memory.retained = 42;') },
            },
        ],
    });

    try {
        await world.tick(1);
        const memoryBefore = await world.readMemory(USERNAME);
        assert.strictEqual(memoryBefore.version, 'old', 'initial active code ran');
        assert.strictEqual(memoryBefore.retained, 42, 'initial code wrote persistent Memory');

        const adapter = createStorageAdapter(world.server);
        const userId = world.botId(USERNAME);
        const activeCode = await adapter.db['users.code'].findOne({ user: userId, activeWorld: true });
        assert.ok(activeCode, 'active code row exists');
        await adapter.db['users.code'].update(
            { _id: activeCode._id },
            {
                $set: {
                    modules: { main: mainCode('new', 'Memory.updated = Memory.retained + 1;') },
                    timestamp: Math.max(Date.now(), (activeCode.timestamp || 0) + 1),
                },
            },
        );

        await world.tick(1);
        const memoryAfter = await world.readMemory(USERNAME);
        assert.strictEqual(memoryAfter.version, 'new', 'updated code ran on the following tick');
        assert.strictEqual(memoryAfter.retained, 42, 'code replacement preserved prior Memory');
        assert.strictEqual(memoryAfter.updated, 43, 'new code could read and extend prior Memory');

        const evalResult = world.evalInBot('Memory.updated', USERNAME);
        const [, updated] = await Promise.all([world.tick(1), evalResult]);
        assert.strictEqual(updated, 43, 'the warm path still delivers console commands and results');

        await adapter.pubsub.publish(adapter.pubsub.keys.RUNTIME_RESTART, '1');
        await world.tick(1);
        assert.deepStrictEqual(await world.readMemory(USERNAME), memoryAfter, 'runtime restart kept code and Memory');
    } finally {
        await world.dispose();
    }

    // A separate world gets an independent active-code generation and Memory.
    const nextWorld = await createWorld({
        ...worldOptions,
        bots: [
            {
                username: USERNAME,
                rooms: ROOM,
                modules: { main: mainCode('next-world', 'Memory.fresh = true;') },
            },
        ],
    });

    try {
        await nextWorld.tick(1);
        const memory = await nextWorld.readMemory(USERNAME);
        assert.deepStrictEqual(memory, { version: 'next-world', fresh: true }, 'next world has fresh Memory and code');
    } finally {
        await nextWorld.dispose();
    }

    console.log('PASS: runtime-code-change (active code replacement, Memory retention, next-world isolation)');
    return {};
}

module.exports = { run };
