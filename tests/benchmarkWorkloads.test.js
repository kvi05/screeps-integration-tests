'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IDS, buildWorkload } = require('../scripts/benchmark/workloads');

function makeWorld(workload, overrides = {}) {
    const names = workload.worldOptions.rooms.map((room) => room.name);
    const objectTypes = {
        controller: 1,
        source: 2,
        spawn: 1,
        ...(workload.inputs.dense ? { road: 20, extension: 8, creep: 6 } : {}),
        ...(workload.inputs.objectCounts.additionalRoadsPerRoom &&
            !workload.inputs.dense && { road: workload.inputs.objectCounts.additionalRoadsPerRoom }),
    };
    const objects = names.flatMap((room) =>
        Object.entries(objectTypes).flatMap(([type, count]) => Array.from({ length: count }, () => ({ room, type }))),
    );
    const eventLog = workload.inputs.dense ? [{ event: 5 }] : [];
    const bots = Object.fromEntries(
        workload.worldOptions.bots.map((bot, index) => [bot.username, { id: `bot-id-${index}` }]),
    );
    const env = {
        keys: { ACTIVE_ROOMS: 'activeRooms', GAMETIME: 'gameTime', MEMORY: 'memory:' },
        smembers: jest.fn(async () => names),
        get: jest.fn(async (key) => (key === 'gameTime' ? '4' : '{}')),
        hget: jest.fn(async () => JSON.stringify(eventLog)),
    };
    const world = {
        rooms: Object.fromEntries(names.map((name) => [name, { name }])),
        bots,
        report: { ticksRun: 3, events: workload.inputs.dense ? [{ event: 5 }] : [] },
        adapter: {
            env,
            db: {
                'rooms.objects': {
                    find: jest.fn(async ({ room }) => objects.filter((object) => object.room === room)),
                },
            },
        },
        readMemory: jest.fn(async () => ({
            benchmarkTick: 3,
            benchmarkPayloadBytes: workload.inputs.syntheticPayloadBytes,
        })),
    };
    return { world: Object.assign(world, overrides.world), env, objects };
}

describe('benchmark workloads', () => {
    test('defines reproducible room counts, bundle size, and bot counts', () => {
        expect(IDS).toEqual([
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
        expect(buildWorkload({ workload: 'simple-1room' }).inputs.roomCount).toBe(1);
        expect(buildWorkload({ workload: 'simple-25rooms' }).inputs.botCount).toBe(1);
        expect(buildWorkload({ workload: 'synthetic-1room' }).inputs.bundleBytes).toBe(1024 * 1024);
        const synthetic = buildWorkload({ workload: 'synthetic-1room' });
        const syntheticSource = synthetic.worldOptions.bots[0].modules.main;
        expect(syntheticSource).toContain('const BENCHMARK_PAYLOAD =');
        expect(syntheticSource).toContain('Memory.benchmarkPayloadBytes = BENCHMARK_PAYLOAD.length');
        expect(syntheticSource).not.toContain('/* deterministic synthetic bundle payload');
        const dense = buildWorkload({ workload: 'dense-25rooms' });
        expect(dense.worldOptions.bots).toHaveLength(4);
        expect(buildWorkload({ workload: 'code-cache-small' }).inputs).toMatchObject({ roomCount: 1, botCount: 1 });
        expect(buildWorkload({ workload: 'code-cache-small' }).inputs.bundleBytes).toBeLessThan(1024);
        expect(buildWorkload({ workload: 'code-cache-large' }).inputs).toMatchObject({
            roomCount: 1,
            botCount: 1,
            bundleBytes: 1536 * 1024,
        });
        expect(buildWorkload({ workload: 'code-cache-multi' }).inputs).toMatchObject({
            roomCount: 25,
            botCount: 4,
            dense: true,
        });
        expect(buildWorkload({ workload: 'rpc-v8-small' }).inputs).toMatchObject({
            roomCount: 1,
            botCount: 1,
            dense: false,
        });
        expect(buildWorkload({ workload: 'rpc-v8-small' }).inputs.bundleBytes).toBeLessThan(1024);
        const rpcDense = buildWorkload({ workload: 'rpc-v8-dense' });
        expect(rpcDense.inputs).toMatchObject({
            roomCount: 25,
            botCount: 4,
            dense: true,
            bundleBytes: 1536 * 1024,
        });
        expect(rpcDense.worldOptions.bots[0].modules.main).toContain('creep.harvest');
        expect(Buffer.byteLength(rpcDense.worldOptions.bots[0].modules['rpc-payload'])).toBeGreaterThan(
            1536 * 1024 - 1024,
        );
        expect(dense.inputs.objectCounts).toMatchObject({ structuresPerRoom: 29, creepsPerRoom: 6, sourcesPerRoom: 2 });
        const viewer100 = buildWorkload({ workload: 'viewer-100objects-1room' });
        const viewer25 = buildWorkload({ workload: 'simple-25rooms' });
        expect(viewer100.inputs.objectCounts.total).toBe(100);
        expect(viewer25.inputs.objectCounts.total).toBe(100);
        expect(viewer100.inputs.objectCounts.additionalRoadsPerRoom).toBe(96);
    });

    test('validates the 100-object one-room workload', async () => {
        const workload = buildWorkload({ workload: 'viewer-100objects-1room' });
        const { world } = makeWorld(workload);
        const result = await workload.validate(world, 3, 1);
        expect(result).toMatchObject({ valid: true, activeRooms: 1 });
        expect(result.observation.objectsByRoom.W0N0).toMatchObject({
            controller: 1,
            source: 2,
            spawn: 1,
            road: 96,
        });
    });

    test('validates raw-compatible active rooms, game time, Memory and dense state/events', async () => {
        const workload = buildWorkload({ workload: 'dense-25rooms' });
        const { world } = makeWorld(workload);
        const result = await workload.validate(world, 3, 1);
        expect(result).toMatchObject({ valid: true, activeRooms: 25, gameTimeChecked: true, memoryTickChecked: true });
        expect(result.eventCount).toBeGreaterThan(0);
        expect(result.observation.objectsByRoom.W0N0).toMatchObject({ controller: 1, source: 2, spawn: 1, creep: 6 });
    });

    test('validates deterministic payload execution for the built-in synthetic bundle', async () => {
        const workload = buildWorkload({ workload: 'synthetic-1room' });
        const { world } = makeWorld(workload);
        const result = await workload.validate(world, 3, 1);
        expect(result.memoryTickChecked).toBe(true);
        world.readMemory.mockResolvedValue({ benchmarkTick: 3, benchmarkPayloadBytes: 1 });
        await expect(workload.validate(world, 3, 1)).rejects.toThrow(/payload mismatch/);
    });

    test('rejects a wrong game time, Memory tick, and ACTIVE_ROOMS set', async () => {
        const workload = buildWorkload({ workload: 'simple-1room' });
        const wrongTime = makeWorld(workload);
        wrongTime.env.get.mockImplementation(async (key) => (key === 'gameTime' ? '3' : '{}'));
        await expect(workload.validate(wrongTime.world, 3, 1)).rejects.toThrow(/Expected gameTime 4/);

        const wrongMemory = makeWorld(workload);
        wrongMemory.world.readMemory.mockResolvedValue({ benchmarkTick: 2 });
        await expect(workload.validate(wrongMemory.world, 3, 1)).rejects.toThrow(/Memory tick mismatch/);

        const wrongRooms = makeWorld(workload);
        wrongRooms.env.smembers.mockResolvedValue(['W0N1']);
        await expect(workload.validate(wrongRooms.world, 3, 1)).rejects.toThrow(/ACTIVE_ROOMS/);
    });

    test('keeps explicit local bundle content and mutated state out of validation output', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-benchmark-local-'));
        const bundlePath = path.join(dir, 'private-bundle.js');
        const privateCode = 'module.exports.loop = function () { Memory.privateValue = "do-not-export"; };';
        fs.writeFileSync(bundlePath, privateCode, 'utf8');
        try {
            const workload = buildWorkload({ workload: 'dense-25rooms', bundlePath });
            fs.rmSync(dir, { recursive: true, force: true });
            expect(workload.inputs).toMatchObject({ localBundle: true, bundleBytes: Buffer.byteLength(privateCode) });
            expect(JSON.stringify(workload.inputs)).not.toContain(privateCode);
            expect(JSON.stringify(workload.inputs)).not.toContain(bundlePath);

            const { world, objects } = makeWorld(workload);
            objects.splice(0, objects.length, { room: 'W0N0', type: 'private-object' });
            world.readMemory.mockRejectedValue(new Error('local bundle Memory must not be inspected'));
            world.report.events = [];
            world.adapter.env.hget.mockResolvedValue('[]');
            const result = await workload.validate(world, 3, 1);
            expect(result.valid).toBe(true);
            expect(result).not.toHaveProperty('observation');
            expect(result).not.toHaveProperty('eventCount');
            expect(world.adapter.db['rooms.objects'].find).not.toHaveBeenCalled();
            expect(world.adapter.env.hget).not.toHaveBeenCalled();
            expect(JSON.stringify(result)).not.toContain('private-object');
            expect(JSON.stringify(result)).not.toContain('do-not-export');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
