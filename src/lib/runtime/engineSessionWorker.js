'use strict';

// This entry point owns a single world's vendor singletons until process exit.
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');

let closeLocal;
process.once('disconnect', () => {
    closeLocal?.();
    process.exit();
});

async function initialize({ port }) {
    const mockupAssets = path.join(
        path.dirname(require.resolve('@cool-andre/screeps-server-mockup/package.json')),
        'assets',
    );
    const dbPath = process.env.DB_PATH;
    const cacheDir = path.dirname(dbPath);
    await fs.mkdir(cacheDir, { recursive: true });
    await Promise.all([
        fs.copyFile(path.join(mockupAssets, 'db.json'), dbPath),
        fs.copyFile(path.join(mockupAssets, 'mods.json'), path.join(cacheDir, 'mods.json')),
    ]);

    const common = require('@screeps/common');
    const driver = require('@screeps/driver');
    require('@screeps/storage');
    const database = require('@screeps/storage/lib/db');
    const queues = require('@screeps/storage/lib/queue');
    const pubsub = require('@screeps/storage/lib/pubsub').create();
    const { ScreepsServer } = require('@cool-andre/screeps-server-mockup');
    const runUser = require('@screeps/engine/dist/runner');
    const processRoom = require('@screeps/engine/dist/processor');
    const config = common.configManager.config;

    common.configManager.load({ strict: true });
    await config.storage.loadDb();
    closeLocal = common.storage.sitBindLocal({ ...database, ...queues, ...pubsub.methods }, pubsub);
    // The bundled database has activity for its demo room. SIT resets the
    // room collections before building the world, so drop the seed entry.
    const { env } = common.storage;
    await env.del(env.keys.ACTIVE_ROOMS);

    const listener = net.createServer(config.storage.socketListener);
    listener.listen(port, '127.0.0.1');
    await once(listener, 'listening');

    // Keep the mockup's main tick ordering. Each queue-shaped adapter finishes
    // its stage in addMulti because there are no independent queue consumers.
    const directStage = (execute) => ({
        async addMulti(items) {
            for (const item of items) await execute(item);
        },
        async whenAllDone() {},
    });
    const tickStages = { usersQueue: directStage(runUser), roomsQueue: directStage(processRoom) };
    return {
        port: listener.address().port,
        updateAccessibleRooms: () => driver.updateAccessibleRoomsList(),
        async start() {
            await driver.sitInitRoles(['main', 'runner', 'processor']);
            await driver.updateAccessibleRoomsList();
            await driver.updateRoomStatusData();
        },
        tick: () => ScreepsServer.prototype.tick.call(tickStages),
    };
}

let session;
let failed = false;
let sequence = Promise.resolve();
process.on('message', ({ id, action, input }) => {
    sequence = sequence.then(async () => {
        try {
            if (failed) throw new Error('Engine session failed');
            if (action === 'initialize') {
                if (session) throw new Error('Engine session is already initialized');
                session = await initialize(input);
                process.send({ id, result: session.port });
            } else {
                if (!session || !Object.hasOwn(session, action) || typeof session[action] !== 'function') {
                    throw new Error(`Invalid engine session action ${action}`);
                }
                await session[action]();
                process.send({ id });
            }
        } catch (error) {
            failed = true;
            process.send({
                id,
                error: { message: error?.message ?? String(error), code: error?.code, stack: error?.stack },
            });
        }
    });
});
