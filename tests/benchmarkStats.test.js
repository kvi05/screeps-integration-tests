'use strict';

const {
    summarizeSamples,
    summarizeRuns,
    comparePairedRuns,
    summarizeRunPhases,
    comparePairedLatencies,
    comparePairedSuites,
    comparePairedProcessMetrics,
} = require('../scripts/benchmark/stats');

describe('benchmark statistics', () => {
    test('summarizes durations with interpolated percentiles and aggregate throughput', () => {
        expect(summarizeSamples([10, 20, 30, 40, 50])).toEqual({
            count: 5,
            totalMs: 150,
            p50Ms: 30,
            p95Ms: 48,
            tps: 1000 / 30,
        });
    });

    test('compares process count, accumulated CPU and RSS on matched engine scenarios', () => {
        const runs = [
            {
                profile: 'engine-in-process/simple-1room',
                pair: 1,
                scenario: 1,
                variant: 'multi-process',
                status: 'ok',
                engineProcess: { processCount: 3, cpuMs: 100, rssBytes: 3000 },
            },
            {
                profile: 'engine-in-process/simple-1room',
                pair: 1,
                scenario: 1,
                variant: 'in-process',
                status: 'ok',
                engineProcess: { processCount: 1, cpuMs: 80, rssBytes: 2500 },
            },
        ];
        expect(
            comparePairedProcessMetrics(runs, {
                profile: 'engine-in-process/simple-1room',
                baselineVariant: 'multi-process',
                candidateVariant: 'in-process',
            }),
        ).toMatchObject({
            processCount: { usedPairCount: 1, pairs: [{ baseline: 3, candidate: 1, absolute: -2 }] },
            cpuMs: { usedPairCount: 1, pairs: [{ baseline: 100, candidate: 80, absolute: -20 }] },
            rssBytes: { usedPairCount: 1, pairs: [{ baseline: 3000, candidate: 2500, absolute: -500 }] },
        });
    });

    test('ignores unusable samples and returns null metrics for empty input', () => {
        expect(summarizeSamples([0, -2, Infinity, NaN, 25])).toEqual({
            count: 1,
            totalMs: 25,
            p50Ms: 25,
            p95Ms: 25,
            tps: 40,
        });
        expect(summarizeSamples([])).toEqual({ count: 0, totalMs: 0, p50Ms: null, p95Ms: null, tps: null });
    });

    test('groups runs, counts statuses and reports only valid measured throughput', () => {
        const groups = summarizeRuns([
            run('base', 'ok', 10, 100),
            run('base', 'ok', 20, 100),
            run('base', 'timeout', 8, 100),
            run('other', 'ok', 5, 50),
        ]);
        expect(groups).toHaveLength(2);
        expect(groups[0]).toMatchObject({
            profile: 'small',
            variant: 'base',
            runCount: 3,
            statusCounts: { ok: 2, invalid: 0, error: 0, timeout: 1, interrupted: 0 },
            usedSampleCount: 30,
            throughput: { count: 2, min: 100, max: 200, mean: 150, p50: 150, p95: 195 },
        });
    });

    test('compares only complete unique successful pairs and reports paired spread', () => {
        const runs = [
            run('base', 'ok', 10, 100, 'p1'),
            run('candidate', 'ok', 12, 100, 'p1'),
            run('base', 'ok', 20, 100, 'p2'),
            run('candidate', 'ok', 18, 100, 'p2'),
            run('base', 'ok', 10, 100, 'missing-candidate'),
            run('base', 'ok', 10, 100, 'duplicate'),
            run('base', 'ok', 10, 100, 'duplicate'),
            run('candidate', 'ok', 20, 100, 'duplicate'),
            run('base', 'ok', 10, 100, 'failed'),
            run('candidate', 'error', 20, 100, 'failed'),
        ];
        const result = comparePairedRuns(runs, {
            profile: 'small',
            baselineVariant: 'base',
            candidateVariant: 'candidate',
        });
        expect(result.usedPairCount).toBe(2);
        expect(result.pairs).toEqual([
            { pair: 'p1', baselineTps: 100, candidateTps: 120, absoluteTps: 20, relativePercent: 20 },
            { pair: 'p2', baselineTps: 200, candidateTps: 180, absoluteTps: -20, relativePercent: -10 },
        ]);
        expect(result.absoluteTps).toMatchObject({ count: 2, min: -20, max: 20, p50: 0, p95: 18 });
        expect(result.relativePercent).toMatchObject({ count: 2, min: -10, max: 20, p50: 5, p95: 18.5 });
    });

    test('returns an empty comparison when no complete pair is measurable', () => {
        const result = comparePairedRuns([], { profile: 'small', baselineVariant: 'base', candidateVariant: 'new' });
        expect(result.usedPairCount).toBe(0);
        expect(result.absoluteTps).toEqual({ count: 0, min: null, max: null, mean: null, p50: null, p95: null });
    });

    test('summarizes run-to-run phase totals and measured per-tick percentiles', () => {
        const result = summarizeRunPhases([
            phaseRun('base', 'ok', 10, 4, 20, 2, 10, 1, 3),
            phaseRun('base', 'ok', 14, 6, 24, 4, 14, 3, 5),
            phaseRun('base', 'error', 100, 100, 100, 100, 100, 100, 100),
        ]);
        expect(result).toHaveLength(1);
        expect(result[0].phases).toEqual({
            first: {
                totalMs: expect.objectContaining({ count: 2, min: 10, max: 14, p50: 12, p95: 13.8 }),
                p50Ms: expect.objectContaining({ count: 2, min: 4, max: 6, p50: 5, p95: 5.9 }),
                p95Ms: expect.objectContaining({ count: 2, min: 20, max: 24, p50: 22, p95: 23.8 }),
            },
            warmup: {
                totalMs: expect.objectContaining({ count: 2, min: 30, max: 42 }),
                p50Ms: expect.objectContaining({ count: 0 }),
                p95Ms: expect.objectContaining({ count: 0 }),
            },
            measured: {
                totalMs: expect.objectContaining({ count: 2, min: 50, max: 70, p50: 60 }),
                p50Ms: expect.objectContaining({ count: 2, min: 2, max: 4, p50: 3 }),
                p95Ms: expect.objectContaining({ count: 2, min: 10, max: 14, p50: 12 }),
            },
            setup: { durationMs: expect.objectContaining({ count: 2, min: 1, max: 3 }) },
            teardown: { durationMs: expect.objectContaining({ count: 2, min: 3, max: 5 }) },
        });
    });

    test('compares paired measured percentiles and cold first tick/setup latency', () => {
        const runs = [
            phaseRun('base', 'ok', 10, 10, 10, 2, 20, 10, 20, 'a'),
            phaseRun('candidate', 'ok', 12, 12, 12, 3, 24, 12, 30, 'a'),
            phaseRun('base', 'ok', 10, 10, 10, 2, 20, 10, 20, 'b'),
            phaseRun('candidate', 'ok', 10, 10, 10, 1, 15, 8, 15, 'b'),
            phaseRun('base', 'ok', 10, 10, 10, 2, 20, 10, 20, 'duplicate'),
            phaseRun('base', 'ok', 10, 10, 10, 2, 20, 10, 20, 'duplicate'),
            phaseRun('candidate', 'ok', 10, 10, 10, 2, 20, 10, 20, 'duplicate'),
        ];
        const result = comparePairedLatencies(runs, {
            profile: 'small',
            baselineVariant: 'base',
            candidateVariant: 'candidate',
        });
        expect(result.metrics.measuredP50Ms).toMatchObject({
            usedPairCount: 2,
            absoluteMs: { count: 2, min: -1, max: 1, p50: 0 },
            relativePercent: { count: 2, min: -50, max: 50 },
        });
        expect(result.metrics.measuredP95Ms.absoluteMs).toMatchObject({ count: 2, min: -5, max: 4 });
        expect(result.metrics.firstTickMs.absoluteMs).toMatchObject({ count: 2, min: 0, max: 2 });
        expect(result.metrics.setupMs.absoluteMs).toMatchObject({ count: 2, min: -2, max: 2 });
    });

    test('matches per-world latency pairs within suite batches', () => {
        const worldRun = (variant, scenario, setupMs, firstMs, engineFirstMs, measuredMs, engineMeasuredMs) => ({
            profile: 'engine-in-process/simple-25rooms',
            variant,
            pair: 1,
            scenario,
            status: 'ok',
            phases: {
                setupMs,
                first: { totalMs: firstMs, detail: { serverMs: { totalMs: engineFirstMs } } },
                measured: { p50Ms: measuredMs, detail: { serverMs: { p50Ms: engineMeasuredMs } } },
            },
        });
        const result = comparePairedLatencies(
            [
                worldRun('multi-process', 1, 200, 300, 250, 150, 100),
                worldRun('in-process', 1, 220, 260, 210, 50, 20),
                worldRun('multi-process', 2, 210, 310, 260, 160, 110),
                worldRun('in-process', 2, 230, 270, 220, 60, 30),
            ],
            {
                profile: 'engine-in-process/simple-25rooms',
                baselineVariant: 'multi-process',
                candidateVariant: 'in-process',
            },
        );
        expect(result.metrics.setupMs).toMatchObject({
            usedPairCount: 2,
            pairs: [{ pair: '1/scenario-1' }, { pair: '1/scenario-2' }],
        });
        expect(result.metrics.firstTickMs.absoluteMs).toMatchObject({ count: 2, min: -40, max: -40 });
        expect(result.metrics.firstEngineTickMs.absoluteMs).toMatchObject({ count: 2, min: -40, max: -40 });
        expect(result.metrics.measuredP50Ms.absoluteMs).toMatchObject({ count: 2, min: -100, max: -100 });
        expect(result.metrics.measuredEngineTickP50Ms.absoluteMs).toMatchObject({ count: 2, min: -80, max: -80 });
    });

    test('compares only unique complete paired suite trials by end-to-end TPS', () => {
        const suites = [
            suite('base', 'a', 100),
            suite('candidate', 'a', 110),
            suite('base', 'b', 100),
            suite('candidate', 'b', 90),
            suite('base', 'incomplete', 100),
            { ...suite('candidate', 'incomplete', 120), complete: false },
            suite('base', 'duplicate', 100),
            suite('base', 'duplicate', 100),
            suite('candidate', 'duplicate', 120),
        ];
        const result = comparePairedSuites(suites, {
            profile: 'suite',
            baselineVariant: 'base',
            candidateVariant: 'candidate',
        });
        expect(result.usedPairCount).toBe(2);
        expect(result.absoluteTps).toMatchObject({ count: 2, min: -10, max: 10, p50: 0 });
        expect(result.relativePercent).toMatchObject({ count: 2, min: -10, max: 10 });
    });
});

function run(variant, status, count, totalMs, pair) {
    return {
        profile: 'small',
        variant,
        status,
        pair,
        phases: { measured: { count, totalMs } },
    };
}

function phaseRun(variant, status, firstMs, firstP50, firstP95, measuredP50, measuredP95, setupMs, teardownMs, pair) {
    return {
        profile: 'small',
        variant,
        status,
        pair,
        phases: {
            first: { totalMs: firstMs, p50Ms: firstP50, p95Ms: firstP95 },
            warmup: { totalMs: firstMs * 3 },
            measured: { totalMs: firstMs * 5, p50Ms: measuredP50, p95Ms: measuredP95 },
            setupMs,
            teardownMs,
        },
    };
}

function suite(variant, pair, endToEndTps) {
    return { profile: 'suite', variant, pair, wallMs: 2000, completedTicks: 10, complete: true, endToEndTps };
}
