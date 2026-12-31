'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EngineSession } = require('../src/lib/runtime/engineSession');
const { ensureEngineSnapshotCompat } = require('../src/lib/runtime/engineSnapshot');
const { engineOptimizationEnvironment } = require('../src/lib/runtime/engineOptimizationEnvironment');
const { LEGACY_OPTIMIZATIONS } = require('../src/lib/config/optimizations');
const { getFreePort } = require('../src/lib/runtime/port');
const { createDispose } = require('../src/lib/runtime/cleanup');
const { createStorageAdapter } = require('../src/lib/runtime/storageAdapter');
const { attachEngineWatch } = require('../src/lib/runtime/runtime');
const { getTerrainMatrixClass } = require('../src/lib/runtime/terrain');

jest.setTimeout(25_000);

beforeAll(() => ensureEngineSnapshotCompat());

async function useSession(mod, callback, options = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sit-engine-session-test-'));
    const cacheDir = path.join(root, 'cache');
    let dispose;
    try {
        await fs.writeFile(path.join(root, 'mod.js'), mod);
        const modfile = path.join(root, 'mods.json');
        await fs.writeFile(modfile, JSON.stringify({ mods: ['./mod.js'] }));
        const server = new EngineSession({
            path: cacheDir,
            port: options.port ?? 0,
            modfile,
            sitEngineEnvironment: engineOptimizationEnvironment({
                ...LEGACY_OPTIMIZATIONS,
                engineInProcess: true,
                engineRpcV8: options.rpcV8 ?? false,
            }),
        });
        const watch = attachEngineWatch(server);
        const adapter = createStorageAdapter(server);
        const releaseRuntime = createDispose(server, adapter, cacheDir);
        dispose = async () => {
            watch.dispose();
            await releaseRuntime();
        };
        await callback({ server, adapter, watch, dispose, cacheDir });
    } finally {
        await dispose?.();
        await fs.rm(root, { force: true, recursive: true });
    }
}

async function startSession(server, adapter) {
    await adapter.world.reset();
    await adapter.world.addRoom('W0N1');
    const TerrainMatrix = getTerrainMatrixClass();
    await adapter.world.setTerrain('W0N1', new TerrainMatrix());
    await server.start();
}

test('loads mods once and copies direct requests, responses and pubsub data across the Loki boundary', async () => {
    const mod = `
        module.exports = ({ common, engine }) => {
            if (engine.sitTestLoaded) throw new Error('mod loaded twice');
            engine.sitTestLoaded = true;
            const roles = [];
            engine.on('init', (role) => roles.push(role));
            const { db, env, pubsub } = common.storage;
            engine.mainLoopCustomStage = async () => {
                const input = { nested: { value: 1 }, optional: undefined, number: Infinity };
                const saved = await db['users.console'].insert(input);
                if (input._id || input.$loki || input.number !== Infinity) throw new Error('Loki mutated the input');
                if ('optional' in saved || saved.number !== null) throw new Error('JSON values changed');
                saved.nested.value = 2;
                const read = await db['users.console'].findOne({ _id: saved._id });
                if (read.nested.value !== 1) throw new Error('insert returned a Loki alias');
                read.nested.value = 3;
                const reread = await db['users.console'].findOne({ _id: saved._id });
                if (reread.nested.value !== 1) throw new Error('findOne returned a Loki alias');
                const event = { value: 9 };
                pubsub.subscribe('test-data', (data) => { data.value = 10; });
                await pubsub.publish('test-data', event);
                if (event.value !== 9) throw new Error('pubsub did not copy the sender data');
                await env.set('test-init-roles', JSON.stringify(roles));
            };
        };
    `;
    await useSession(
        mod,
        async ({ server, adapter, dispose, cacheDir }) => {
            await startSession(server, adapter);
            await server.tick();
            expect(JSON.parse(await adapter.env.get('test-init-roles'))).toEqual(['main', 'runner', 'processor']);
            expect(Object.keys(server.processes)).toEqual(['engine_session']);
            const child = server.processes.engine_session;
            await dispose();
            expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
            await expect(fs.stat(cacheDir)).rejects.toMatchObject({ code: 'ENOENT' });
        },
        { rpcV8: true },
    );
});

test('a mod error before storage readiness rejects startup and releases the session', async () => {
    const port = await getFreePort();
    await useSession(
        "module.exports = () => { throw new Error('mod boot error'); };",
        async ({ server, dispose, cacheDir }) => {
            await expect(server.connect()).rejects.toThrow(/initialize: Error loading mod .*mod boot error/);
            await dispose();
            expect(server.connected).toBe(false);
            await expect(fs.stat(cacheDir)).rejects.toMatchObject({ code: 'ENOENT' });
        },
        { port },
    );
});

test('a session that misses its readiness deadline is killed and cleaned up', async () => {
    await useSession('module.exports = () => {};', async ({ server, dispose, cacheDir }) => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            const rejection = expect(server.connect()).rejects.toThrow('initialize timed out');
            await jest.advanceTimersByTimeAsync(15_000);
            await rejection;
        } finally {
            jest.useRealTimers();
        }
        await dispose();
        const { exitCode, signalCode } = server.processes.engine_session;
        expect(exitCode !== null || signalCode !== null).toBe(true);
        await expect(fs.stat(cacheDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
});

test('a direct tick failure reaches the caller and the terminated session cannot advance again', async () => {
    const mod = `
        module.exports = ({ engine }) => {
            engine.mainLoopCustomStage = () => { throw new Error('mod tick error'); };
        };
    `;
    await useSession(mod, async ({ server, adapter, watch, dispose }) => {
        await startSession(server, adapter);
        const release = watch.activate(dispose);
        try {
            await expect(watch.race(server.tick())).rejects.toThrow('[engine_session] tick: mod tick error');
            await expect(server.tick()).rejects.toThrow('mod tick error');
            expect(server.connected).toBe(false);
        } finally {
            await release();
        }
    });
});

test('engine watch rejects pending work on an unexpected child exit', async () => {
    await useSession('module.exports = () => {};', async ({ server, adapter, watch, dispose }) => {
        await startSession(server, adapter);
        const release = watch.activate(dispose);
        try {
            server.processes.engine_session.kill();
            await expect(watch.race(new Promise(() => {}))).rejects.toMatchObject({ code: 'ENGINE_CRASH' });
            expect(server.connected).toBe(false);
        } finally {
            await release();
        }
    });
});
