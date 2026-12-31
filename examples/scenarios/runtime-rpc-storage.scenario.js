'use strict';

const assert = require('node:assert');
const { createWorld, spec } = require('screeps-integration-tests');
const { assertNoErrors } = require('screeps-integration-tests/assertions');
const { createStorageAdapter } = require('../../src/lib/runtime/storageAdapter');

const ROOM = 'W0N1';
const USERNAME = 'rpc-storage-bot';

const MAIN = [
    'module.exports.loop = function () {',
    '    Memory.rpcTicks = (Memory.rpcTicks || 0) + 1;',
    '    if (Memory.rpcTicks === 2) Game.notify("rpc-storage-notification", 0);',
    '};',
].join('\n');

/**
 * Scenario: runtime-rpc-storage.
 *
 * Runs a real bot through the engine runner and processor so normal tick work
 * exercises storage RPCs for DB-backed room state, Memory in env, work queues,
 * and notification intents. It then publishes a runtime restart and verifies
 * that the bot continues with its saved Memory and that the report is clean.
 *
 * Run: npm run test:integration -- --only runtime-rpc-storage
 *
 * @param {Object} [opts]
 * @returns {Promise<Object>}
 */
async function run(opts = {}) {
    const world = await createWorld({
        rooms: [
            {
                name: ROOM,
                controller: spec.controller({ level: 1 }),
                sources: [spec.source(15, 15)],
                structures: [spec.spawn(25, 25)],
            },
        ],
        bots: [{ username: USERNAME, rooms: ROOM, modules: { main: MAIN } }],
        ticks: 0,
        logLevel: 'error',
        ...opts,
    });

    try {
        await world.tick(3);

        const adapter = createStorageAdapter(world.server);
        const userId = world.botId(USERNAME);
        const roomObjects = await adapter.db['rooms.objects'].find({ room: ROOM });
        assert.ok(
            roomObjects.some((object) => object.type === 'controller'),
            'processor read room objects from storage',
        );

        const notifications = await adapter.db['users.notifications'].find({ user: userId });
        assert.ok(
            notifications.some((notification) => notification.message === 'rpc-storage-notification'),
            'notification intent was persisted through storage',
        );

        assert.strictEqual(
            Number(await adapter.env.get(adapter.env.keys.GAMETIME)),
            4,
            'environment reports advanced game time',
        );
        assert.strictEqual((await world.readMemory(USERNAME)).rpcTicks, 3, 'runner loaded and saved bot Memory');

        // The normal runner/processor queue is exercised by each tick above.
        // Restart through pub/sub and check the next queued tick still runs.
        await adapter.pubsub.publish(adapter.pubsub.keys.RUNTIME_RESTART, '1');
        await world.tick(1);

        const memory = await world.readMemory(USERNAME);
        assert.strictEqual(memory.rpcTicks, 4, 'bot resumed after the pub/sub runtime restart');
        assert.strictEqual(world.report.ticksRun, 4, 'report counts ticks completed across restart');
        assertNoErrors(world.report);
        assert.strictEqual(world.report.finalMemory[USERNAME].rpcTicks, 4, 'final report Memory matches storage');

        console.log('PASS: runtime-rpc-storage (DB, env, queue, pub/sub and report paths)');
        return world.report;
    } finally {
        await world.dispose();
    }
}

module.exports = { run };
