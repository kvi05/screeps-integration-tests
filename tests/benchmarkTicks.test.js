'use strict';

const { parseOptions } = require('../scripts/benchmark-ticks');
const { planSeries } = require('../scripts/benchmark/series');
const {
    runSteps,
    summarizePhase,
    trackRoomObjectReads,
    createCodeCacheProbe,
    createEngineRpcProbe,
    summarizeProcessSnapshot,
} = require('../scripts/benchmark/worker');

test('the default baseline creates five fresh alternating pairs for both real workloads', () => {
    const options = parseOptions([]);
    expect(options).toMatchObject({ jobs: 1, runs: 5, warmup: 50, ticks: 500, timing: 'detailed' });
    const { trials } = planSeries(options);
    expect(trials).toHaveLength(20);
    for (const start of [0, 10]) {
        const group = trials.slice(start, start + 10);
        expect(group.map(({ pair, variant }) => [pair, variant.id])).toEqual([
            [1, 'engine'],
            [1, 'sit'],
            [2, 'sit'],
            [2, 'engine'],
            [3, 'engine'],
            [3, 'sit'],
            [4, 'sit'],
            [4, 'engine'],
            [5, 'engine'],
            [5, 'sit'],
        ]);
        expect(group.map(({ group: { workload } }) => workload)).toEqual(
            Array(10).fill(start === 0 ? 'simple-1room' : 'simple-25rooms'),
        );
    }
});

test('quick, cold, candidate and metrics options resolve explicitly', () => {
    expect(parseOptions(['--quick'])).toMatchObject({ runs: 1, warmup: 3, ticks: 8 });
    expect(parseOptions(['--profile', 'cold'])).toMatchObject({ warmup: 0, ticks: 0 });
    const options = parseOptions(['--profile', 'metrics', '--candidate', '.', '--runs', '2', '--metrics-every', '7']);
    const { trials } = planSeries(options);
    expect(trials.map(({ variant }) => variant.id)).toEqual(['baseline', 'candidate', 'candidate', 'baseline']);
    expect(trials.every(({ group }) => group.metrics.every === 7 && group.metrics.rooms && group.metrics.bots)).toBe(
        true,
    );
});

test('resolves requested optimizations before planning a benchmark', () => {
    const options = parseOptions(['--quick'], { SIT_OPT_BATCH_EVENT_LOGS: '1', SIT_OPT_ENGINE_CODE_CACHE: '0' });
    expect(options.optimizations).toMatchObject({
        batchEventLogs: true,
        engineCodeCache: false,
        viewerSingleSseSerialization: false,
    });
    expect(() => parseOptions(['--quick'], { SIT_OPT_BATCH_EVENT_LOGS: 'true' })).toThrow('SIT_OPT_BATCH_EVENT_LOGS');
});

test('room-guard alternates only the accessible-room setting', () => {
    const options = parseOptions(['--profile', 'room-guard', '--runs', '2'], {
        SIT_OPT_ENGINE_RESET_ACTIVE_ROOMS: '1',
    });
    const { trials } = planSeries(options);
    expect(trials.map(({ variant }) => variant.optimizations.engineRoomGuard)).toEqual([false, true, true, false]);
    for (const { variant } of trials) {
        expect(variant.optimizations).toEqual({ ...options.optimizations, engineRoomGuard: variant.id === 'guarded' });
    }
    expect(() => parseOptions(['--profile', 'room-guard', '--candidate', '.'])).toThrow('one checkout');
});

test('code-cache profile creates fresh pairs with engine RPC V8 disabled', () => {
    const options = parseOptions(['--profile', 'code-cache', '--runs', '2'], { SIT_OPT_ENGINE_RPC_V8: '1' });
    const { matrix, trials } = planSeries(options);
    expect(matrix.map(({ workload }) => workload)).toEqual([
        'code-cache-small',
        'code-cache-large',
        'code-cache-multi',
    ]);
    expect(trials).toHaveLength(12);
    expect(trials.map(({ variant }) => variant.id)).toEqual([
        'uncached',
        'cached',
        'cached',
        'uncached',
        'uncached',
        'cached',
        'cached',
        'uncached',
        'uncached',
        'cached',
        'cached',
        'uncached',
    ]);
    expect(trials.every(({ variant }) => variant.optimizations.engineRpcV8 === false)).toBe(true);
    expect(trials.map(({ variant }) => variant.optimizations.engineCodeCache)).toEqual([
        false,
        true,
        true,
        false,
        false,
        true,
        true,
        false,
        false,
        true,
        true,
        false,
    ]);
});

test('code-cache rejects an external candidate checkout because variants share one checkout', () => {
    expect(() => parseOptions(['--profile', 'code-cache', '--candidate', '.'])).toThrow(
        'code-cache compares flags in one checkout',
    );
});

test('engine-rpc profile pairs only JSON/V8 framing on two fixed multi-process workloads', () => {
    const options = parseOptions(['--profile', 'engine-rpc', '--runs', '2'], {
        SIT_OPT_ENGINE_RPC_V8: '1',
        SIT_OPT_ENGINE_CODE_CACHE: '1',
    });
    const { matrix, trials } = planSeries(options);
    expect(matrix.map(({ workload }) => workload)).toEqual(['rpc-v8-small', 'rpc-v8-dense']);
    expect(trials).toHaveLength(8);
    for (const group of matrix) {
        expect(group.variants.map(({ id }) => id)).toEqual(['json', 'v8']);
        expect(group.variants.map(({ optimizations }) => optimizations.engineRpcV8)).toEqual([false, true]);
        expect(group.variants.every(({ optimizations }) => optimizations.engineCodeCache === false)).toBe(true);
        expect(group.variants.every(({ optimizations }) => optimizations.engineInProcess === false)).toBe(true);
        expect(group.variants.every(({ mode }) => mode === 'headless')).toBe(true);
    }
    expect(trials.slice(0, 4).map(({ pair, variant }) => [pair, variant.id])).toEqual([
        [1, 'json'],
        [1, 'v8'],
        [2, 'v8'],
        [2, 'json'],
    ]);
});

test('engine-rpc summarizes framed bytes and role CPU without payloads', () => {
    expect(
        createEngineRpcProbe(
            [
                {
                    role: 'runner',
                    cpuMicros: 24000,
                    frames: { clientsToStorage: { frames: 4, bytes: 800, byCodec: { json: 0, v8: 800 } } },
                },
                {
                    role: 'storage',
                    cpuMicros: 12000,
                    frames: { storageToClients: { frames: 4, bytes: 300, byCodec: { json: 0, v8: 300 } } },
                },
            ],
            4,
        ),
    ).toMatchObject({
        measuredTicks: 4,
        cpuMsByProcess: {
            runner: { cpuMs: 24, cpuMsPerTick: 6 },
            storage: { cpuMs: 12, cpuMsPerTick: 3 },
        },
        framedBytes: {
            clientsToStorage: { frames: 4, bytes: 800, bytesPerTick: 200, byCodec: { v8: 800 } },
            storageToClients: { frames: 4, bytes: 300, bytesPerTick: 75, byCodec: { v8: 300 } },
        },
    });
});

test('code-cache probe consumes per-tick records once and aggregates several bots', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-code-probe-'));
    const file = path.join(dir, 'probe.jsonl');
    try {
        fs.writeFileSync(
            file,
            '{"gameTime":10,"runtimeDataMs":4,"codeReads":1,"codeResponseBytes":120,"codeReadMs":2}\n',
        );
        const probe = createCodeCacheProbe(file);
        expect(probe.read(10)).toEqual({
            codeReads: 1,
            codeResponseBytes: 120,
            runtimeDataMs: 4,
            codeReadMs: 2,
            runtimeDataCalls: 1,
        });
        fs.appendFileSync(
            file,
            '{"gameTime":11,"runtimeDataMs":6,"codeReads":0,"codeResponseBytes":0,"codeReadMs":0}\n{"gameTime":11,"runtimeDataMs":7,"codeReads":0,"codeResponseBytes":0,"codeReadMs":0}\n',
        );
        expect(probe.read(11)).toEqual({
            codeReads: 0,
            codeResponseBytes: 0,
            runtimeDataMs: 13,
            codeReadMs: 0,
            runtimeDataCalls: 2,
        });
        expect(probe.read(11)).toEqual({
            codeReads: 0,
            codeResponseBytes: 0,
            runtimeDataMs: 0,
            codeReadMs: 0,
            runtimeDataCalls: 0,
        });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('event log pairs alternate only the room event log switch', () => {
    const options = parseOptions(['--profile', 'event-logs', '--runs', '2'], { SIT_OPT_BATCH_ROOM_OBSERVATIONS: '1' });
    const { matrix, trials } = planSeries(options);
    expect(matrix.map(({ workload }) => workload)).toEqual(['simple-1room', 'simple-25rooms']);
    expect(trials.map(({ variant }) => variant.id)).toEqual([
        'hget',
        'hmget',
        'hmget',
        'hget',
        'hget',
        'hmget',
        'hmget',
        'hget',
    ]);
    for (const { variant } of trials) {
        expect(variant.mode).toBe('headless');
        expect(variant.optimizations).toEqual({ ...options.optimizations, batchEventLogs: variant.id === 'hmget' });
    }
});

test('room observations pair the batch switch across workloads and sampling cadences', () => {
    const options = parseOptions(['--profile', 'room-observations', '--quick'], {
        SIT_OPT_BATCH_EVENT_LOGS: '1',
    });
    const { matrix, trials } = planSeries(options);
    expect(matrix).toHaveLength(6);
    expect(matrix.map(({ key }) => key)).toEqual([
        'room-observations/simple-1room/metrics-off',
        'room-observations/simple-1room/metrics-1',
        'room-observations/simple-1room/metrics-3',
        'room-observations/simple-25rooms/metrics-off',
        'room-observations/simple-25rooms/metrics-1',
        'room-observations/simple-25rooms/metrics-3',
    ]);
    expect(trials).toHaveLength(12);
    for (const group of matrix) {
        expect(group.variants.map(({ id }) => id)).toEqual(['legacy', 'batched']);
        expect(group.variants.every(({ optimizations }) => optimizations.batchEventLogs)).toBe(true);
        expect(group.variants.map(({ optimizations }) => optimizations.batchRoomObservations)).toEqual([false, true]);
    }
    expect(matrix.map(({ metrics }) => metrics.every)).toEqual([0, 1, 3, 0, 1, 3]);
});

test('Viewer object-read profile pairs one SSE client workload with only shared reads switched', () => {
    const options = parseOptions(['--profile', 'viewer-objects', '--quick'], {
        SIT_OPT_VIEWER_SINGLE_SSE_SERIALIZATION: '1',
    });
    const { matrix, trials } = planSeries(options);
    expect(options.workloads).toEqual(['viewer-100objects-1room', 'simple-25rooms']);
    expect(matrix.map(({ workload }) => workload)).toEqual(['viewer-100objects-1room', 'simple-25rooms']);
    expect(trials).toHaveLength(4);
    for (const group of matrix) {
        expect(group.variants.map(({ id }) => id)).toEqual(['separate-reads', 'shared-read']);
        expect(group.variants.every(({ mode }) => mode === 'viewer')).toBe(true);
        expect(group.variants.map(({ optimizations }) => optimizations.viewerSharedObjectRead)).toEqual([false, true]);
        expect(group.variants.every(({ optimizations }) => optimizations.viewerSingleSseSerialization)).toBe(true);
    }
});

test('Viewer SSE profile pairs serialization across 0, 1 and 3 clients per workload', () => {
    const options = parseOptions(['--profile', 'viewer-sse', '--runs', '2', '--quick']);
    const { matrix, trials } = planSeries(options);
    expect(options.workloads).toEqual(['simple-1room', 'simple-25rooms']);
    expect(matrix.map(({ key, workload, clientCount }) => [key, workload, clientCount])).toEqual([
        ['viewer-sse/simple-1room/clients-0', 'simple-1room', 0],
        ['viewer-sse/simple-1room/clients-1', 'simple-1room', 1],
        ['viewer-sse/simple-1room/clients-3', 'simple-1room', 3],
        ['viewer-sse/simple-25rooms/clients-0', 'simple-25rooms', 0],
        ['viewer-sse/simple-25rooms/clients-1', 'simple-25rooms', 1],
        ['viewer-sse/simple-25rooms/clients-3', 'simple-25rooms', 3],
    ]);
    expect(trials).toHaveLength(24);
    for (const group of matrix) {
        expect(group.variants.map(({ id }) => id)).toEqual(['per-client-serialization', 'shared-serialization']);
        expect(group.variants.every(({ mode }) => mode === 'viewer')).toBe(true);
        expect(group.variants.map(({ optimizations }) => optimizations.viewerSingleSseSerialization)).toEqual([
            false,
            true,
        ]);
    }
    expect(trials.slice(0, 4).map(({ pair, variant }) => [pair, variant.id])).toEqual([
        [1, 'per-client-serialization'],
        [1, 'shared-serialization'],
        [2, 'shared-serialization'],
        [2, 'per-client-serialization'],
    ]);
});

test('engine profile keeps direct engine workers', () => {
    const { trials } = planSeries(parseOptions(['--profile', 'engine', '--quick']));
    expect(trials).toHaveLength(1);
    expect(trials[0].variant.mode).toBe('engine');
});

test('engine-in-process profile pairs only its flag with other optimizations off and fixed jobs', () => {
    const options = parseOptions(['--profile', 'engine-in-process', '--runs', '2', '--jobs', '2', '--scenarios', '3'], {
        SIT_OPT_ENGINE_IN_PROCESS: '1',
        SIT_OPT_BATCH_EVENT_LOGS: '1',
        SIT_OPT_ENGINE_RPC_V8: '1',
    });
    const { matrix, trials } = planSeries(options);
    expect(matrix.map(({ workload }) => workload)).toEqual(['simple-1room', 'simple-25rooms']);
    expect(trials).toHaveLength(8);
    for (const group of matrix) {
        expect(group.variants.map(({ id }) => id)).toEqual(['multi-process', 'in-process']);
        expect(group.variants.map(({ optimizations }) => optimizations.engineInProcess)).toEqual([false, true]);
        for (const [index, { optimizations }] of group.variants.entries()) {
            expect(optimizations.engineInProcess).toBe(index === 1);
            expect(
                Object.entries(optimizations)
                    .filter(([key]) => key !== 'engineInProcess')
                    .every(([, value]) => value === false),
            ).toBe(true);
        }
    }
    expect(trials.slice(0, 4).map(({ pair, variant }) => [pair, variant.id])).toEqual([
        [1, 'multi-process'],
        [1, 'in-process'],
        [2, 'in-process'],
        [2, 'multi-process'],
    ]);
    expect(() => parseOptions(['--profile', 'engine-in-process', '--candidate', '.'])).toThrow(
        'compares flags in one checkout',
    );
});

test('engine process resource totals are unavailable when one known role PID cannot be sampled', () => {
    expect(
        summarizeProcessSnapshot(
            [
                ['storage', 11],
                ['engine_runner', 22],
            ],
            [{ pid: 11, cpuMs: 5, rssBytes: 100 }],
        ),
    ).toEqual({
        count: 2,
        complete: false,
        roles: [
            { role: 'storage', pid: 11, cpuMs: 5, rssBytes: 100 },
            { role: 'engine_runner', pid: 22, available: false },
        ],
        cpuMs: null,
        rssBytes: null,
    });
});

test('measures room object RPC count, response bytes and duration during a tick', async () => {
    const collection = {
        async find() {
            return [{ _id: 'room-object' }];
        },
        async findOne() {
            return { _id: 'controller' };
        },
    };
    const tracker = trackRoomObjectReads(collection);
    tracker.start();
    await collection.find({ room: 'W0N0' });
    await collection.findOne({ room: 'W0N0' });
    const sample = tracker.finish();
    tracker.restore();
    expect(sample).toMatchObject({
        roomObjectReads: 2,
        roomObjectResponseBytes:
            Buffer.byteLength(JSON.stringify([{ _id: 'room-object' }])) +
            Buffer.byteLength(JSON.stringify({ _id: 'controller' })),
    });
    expect(sample.roomObjectReadMs).toBeGreaterThanOrEqual(0);
});

test.each([
    ['--runs', '0'],
    ['--ticks', '1e3'],
    ['--workload', '../private.js'],
    ['--profile', 'cold', '--ticks', '1'],
    ['--profile', 'room-observations', '--metrics-every', '7'],
    ['--profile', 'room-observations', '--candidate', '.'],
    ['--candidate', '.'],
    ['--jobs', '2'],
])('rejects invalid benchmark options %p', (...args) => expect(() => parseOptions(args)).toThrow());

test('keeps phase samples separate and discards the step that recorded a bot error', async () => {
    const report = { ticksRun: 0, errors: [], frameworkWarnings: [] };
    const timing = { required: true };
    const world = {
        report,
        tick: jest.fn(async () => {
            report.ticksRun++;
            timing.latest = { serverMs: report.ticksRun * 10 };
            if (report.ticksRun === 5) report.errors.push('private bot error');
        }),
    };
    const checkpoint = jest.fn();
    const first = [];
    const warmup = [];
    const measured = [];
    await expect(runSteps(world, 1, first, timing, checkpoint)).resolves.toBeNull();
    await expect(runSteps(world, 2, warmup, timing, checkpoint)).resolves.toBeNull();
    await expect(runSteps(world, 5, measured, timing, checkpoint)).resolves.toBe('BOT_ERROR');
    expect(report.ticksRun).toBe(5);
    expect([first, warmup, measured].map((steps) => summarizePhase(steps).detail.serverMs.p50Ms)).toEqual([10, 25, 40]);
    expect([first, warmup, measured].map((steps) => summarizePhase(steps).count)).toEqual([1, 2, 1]);
});

test('detects an early stop before recording any timing sample', async () => {
    const world = { report: { ticksRun: 0, errors: [], frameworkWarnings: [] }, tick: jest.fn() };
    const steps = [];
    await expect(runSteps(world, 4, steps, { required: false }, jest.fn())).resolves.toBe('TICK_COUNT');
    expect(steps).toHaveLength(0);
    expect(world.tick).toHaveBeenCalledTimes(1);
});

test('summarizes event log RPC durations and counts separately from the step', () => {
    const phase = summarizePhase([
        { stepMs: 8, eventLogRpcMs: 1, hget: 0, hmget: 1 },
        { stepMs: 10, eventLogRpcMs: 3, hget: 0, hmget: 1 },
    ]);
    expect(phase).toMatchObject({
        p50Ms: 9,
        detail: { eventLogRpcMs: { p50Ms: 2 } },
        eventLogRpc: { hget: 0, hmget: 2 },
    });
});

test('summarizes room object RPC and response bytes separately from tick time', () => {
    expect(
        summarizePhase([
            { stepMs: 8, roomObjectReadMs: 1, roomObjectReads: 2, roomObjectResponseBytes: 120 },
            { stepMs: 10, roomObjectReadMs: 3, roomObjectReads: 1, roomObjectResponseBytes: 80 },
        ]),
    ).toMatchObject({
        p50Ms: 9,
        detail: { roomObjectReadMs: { p50Ms: 2 } },
        roomObjectReads: 3,
        roomObjectResponseBytes: 200,
    });
});
