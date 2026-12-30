'use strict';

const { parseOptions } = require('../scripts/benchmark-ticks');
const { planSeries } = require('../scripts/benchmark/series');
const { runSteps, summarizePhase } = require('../scripts/benchmark/worker');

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

test.each([
    ['--runs', '0'],
    ['--ticks', '1e3'],
    ['--workload', '../private.js'],
    ['--profile', 'cold', '--ticks', '1'],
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
