'use strict';

const RUN_STATUSES = ['ok', 'invalid', 'error', 'timeout', 'interrupted'];

function finitePositive(value) {
    return Number.isFinite(value) && value > 0;
}

function percentile(sortedValues, probability) {
    if (sortedValues.length === 0) return null;
    const position = (sortedValues.length - 1) * probability;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    if (lower === upper) return sortedValues[lower];
    return sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * (position - lower);
}

/** Summarize positive finite per-tick durations in milliseconds. */
function summarizeSamples(samplesMs) {
    if (!Array.isArray(samplesMs)) throw new TypeError('samplesMs must be an array');
    const samples = samplesMs.filter(finitePositive).sort((a, b) => a - b);
    const count = samples.length;
    const totalMs = samples.reduce((sum, sample) => sum + sample, 0);
    return {
        count,
        totalMs,
        p50Ms: count ? percentile(samples, 0.5) : null,
        p95Ms: count ? percentile(samples, 0.95) : null,
        tps: totalMs > 0 ? (count * 1000) / totalMs : null,
    };
}

function measuredThroughput(run) {
    const measured = run && run.phases && run.phases.measured;
    if (!measured || !Number.isInteger(measured.count) || measured.count <= 0 || !finitePositive(measured.totalMs))
        return null;
    return (measured.count * 1000) / measured.totalMs;
}

function summarizeDistribution(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    if (!sorted.length) return { count: 0, min: null, max: null, mean: null, p50: null, p95: null };
    return {
        count: sorted.length,
        min: sorted[0],
        max: sorted[sorted.length - 1],
        mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
        p50: percentile(sorted, 0.5),
        p95: percentile(sorted, 0.95),
    };
}

/** Group runs by profile and variant, excluding non-ok or malformed runs from throughput. */
function summarizeRuns(runs) {
    if (!Array.isArray(runs)) throw new TypeError('runs must be an array');
    const groups = new Map();
    for (const run of runs) {
        if (!run || typeof run.profile !== 'string' || typeof run.variant !== 'string') continue;
        const key = JSON.stringify([run.profile, run.variant]);
        if (!groups.has(key)) {
            groups.set(key, {
                profile: run.profile,
                variant: run.variant,
                runCount: 0,
                statusCounts: Object.fromEntries(RUN_STATUSES.map((status) => [status, 0])),
                usedSampleCount: 0,
                throughputTps: [],
            });
        }
        const group = groups.get(key);
        group.runCount += 1;
        if (Object.hasOwn(group.statusCounts, run.status)) group.statusCounts[run.status] += 1;
        else group.statusCounts.other = (group.statusCounts.other || 0) + 1;
        const tps = run.status === 'ok' ? measuredThroughput(run) : null;
        if (tps !== null) {
            group.throughputTps.push(tps);
            group.usedSampleCount += run.phases.measured.count;
        }
    }
    return Array.from(groups.values(), (group) => ({
        ...group,
        throughput: summarizeDistribution(group.throughputTps),
    }));
}

/** Compare matched successful runs; incomplete or duplicate pair members are omitted. */
function comparePairedRuns(runs, options = {}) {
    const pairs = matchedPairs(runs, options, (run) => run.status === 'ok');
    return summarizeThroughputEffects(pairs, measuredThroughput, options);
}

/** Summarize per-run wall time and tick latency for each phase. */
function summarizeRunPhases(runs) {
    if (!Array.isArray(runs)) throw new TypeError('runs must be an array');
    const groups = new Map();
    for (const run of runs) {
        if (!run || typeof run.profile !== 'string' || typeof run.variant !== 'string' || run.status !== 'ok') continue;
        const key = JSON.stringify([run.profile, run.variant]);
        if (!groups.has(key)) groups.set(key, { profile: run.profile, variant: run.variant, samples: {} });
        const group = groups.get(key);
        const phases = run.phases || {};
        for (const phaseName of ['first', 'warmup', 'measured']) {
            const phase = phases[phaseName];
            if (!phase || !finitePositive(phase.totalMs)) continue;
            if (!group.samples[phaseName]) group.samples[phaseName] = { totalMs: [], p50Ms: [], p95Ms: [] };
            const sample = group.samples[phaseName];
            sample.totalMs.push(phase.totalMs);
            if (finitePositive(phase.p50Ms)) sample.p50Ms.push(phase.p50Ms);
            if (finitePositive(phase.p95Ms)) sample.p95Ms.push(phase.p95Ms);
        }
        for (const phaseName of ['setup', 'teardown']) {
            const duration = phases[`${phaseName}Ms`];
            if (!finitePositive(duration)) continue;
            if (!group.samples[phaseName]) group.samples[phaseName] = { durationMs: [] };
            group.samples[phaseName].durationMs.push(duration);
        }
    }
    return Array.from(groups.values(), (group) => ({
        profile: group.profile,
        variant: group.variant,
        phases: Object.fromEntries(
            Object.entries(group.samples).map(([name, sample]) => [
                name,
                name === 'setup' || name === 'teardown'
                    ? { durationMs: summarizeDistribution(sample.durationMs) }
                    : {
                          totalMs: summarizeDistribution(sample.totalMs),
                          p50Ms: summarizeDistribution(sample.p50Ms),
                          p95Ms: summarizeDistribution(sample.p95Ms),
                      },
            ]),
        ),
    }));
}

function matchedPairs(records, { profile, baselineVariant, candidateVariant }, isValid) {
    if (!Array.isArray(records)) throw new TypeError('records must be an array');
    if (typeof baselineVariant !== 'string' || typeof candidateVariant !== 'string') {
        throw new TypeError('baselineVariant and candidateVariant must be strings');
    }
    const pairs = new Map();
    for (const record of records) {
        if (
            !record ||
            record.profile !== profile ||
            (record.variant !== baselineVariant && record.variant !== candidateVariant) ||
            record.pair === null ||
            record.pair === undefined
        )
            continue;
        const key = JSON.stringify([record.pair, record.scenario ?? null]);
        if (!pairs.has(key)) pairs.set(key, { baseline: [], candidate: [] });
        pairs.get(key)[record.variant === baselineVariant ? 'baseline' : 'candidate'].push(record);
    }
    const matched = [];
    for (const pair of pairs.values()) {
        if (pair.baseline.length !== 1 || pair.candidate.length !== 1) continue;
        const baseline = pair.baseline[0];
        const candidate = pair.candidate[0];
        if (isValid(baseline) && isValid(candidate)) {
            const scenario = baseline.scenario ?? candidate.scenario;
            matched.push({
                pair: scenario === undefined ? String(baseline.pair) : `${baseline.pair}/scenario-${scenario}`,
                baseline,
                candidate,
            });
        }
    }
    return matched;
}

function summarizeEffects(pairs, getValue) {
    const effects = pairs
        .map(({ pair, baseline, candidate }) => {
            const baselineValue = getValue(baseline);
            const candidateValue = getValue(candidate);
            if (!finitePositive(baselineValue) || !finitePositive(candidateValue)) return null;
            const absoluteMs = candidateValue - baselineValue;
            return {
                pair,
                baselineMs: baselineValue,
                candidateMs: candidateValue,
                absoluteMs,
                relativePercent: (absoluteMs / baselineValue) * 100,
            };
        })
        .filter(Boolean);
    return {
        usedPairCount: effects.length,
        pairs: effects,
        absoluteMs: summarizeDistribution(effects.map((effect) => effect.absoluteMs)),
        relativePercent: summarizeDistribution(effects.map((effect) => effect.relativePercent)),
    };
}

/** Compare paired successful run latency metrics without mixing them with TPS. */
function comparePairedLatencies(runs, options = {}) {
    const pairs = matchedPairs(runs, options, (run) => run.status === 'ok');
    const phaseValue = (phase, field) => (run) => run.phases?.[phase]?.[field];
    const metrics = {
        measuredP50Ms: summarizeEffects(pairs, phaseValue('measured', 'p50Ms')),
        measuredP95Ms: summarizeEffects(pairs, phaseValue('measured', 'p95Ms')),
        firstTickMs: summarizeEffects(pairs, (run) => run.phases?.first?.totalMs),
        firstEngineTickMs: summarizeEffects(pairs, (run) => run.phases?.first?.detail?.serverMs?.totalMs),
        measuredEngineTickP50Ms: summarizeEffects(pairs, (run) => run.phases?.measured?.detail?.serverMs?.p50Ms),
        setupMs: summarizeEffects(pairs, (run) => run.phases?.setupMs),
    };
    if (pairs.some(({ baseline, candidate }) => baseline.viewer || candidate.viewer)) {
        metrics.viewerSendToSseParseP95Ms = summarizeEffects(
            pairs,
            (run) => run.viewer?.sendToSseParseMs?.measured?.p95Ms,
        );
    }
    return {
        profile: options.profile,
        baselineVariant: options.baselineVariant,
        candidateVariant: options.candidateVariant,
        metrics,
    };
}

/** Compare matched complete suite trials by their end-to-end throughput. */
function comparePairedSuites(suites, options = {}) {
    const pairs = matchedPairs(
        suites,
        options,
        (suite) => suite.complete === true && Number.isInteger(suite.completedTicks) && suite.completedTicks > 0,
    );
    return summarizeThroughputEffects(pairs, (suite) => suite.endToEndTps, options);
}

/** Compare per-world role process count, CPU and peak observation RSS for matched scenarios. */
function comparePairedProcessMetrics(runs, options = {}) {
    const records = runs.filter((run) => run?.profile === options.profile && run.status === 'ok' && run.engineProcess);
    const pairs = new Map();
    for (const run of records) {
        if (run.variant !== options.baselineVariant && run.variant !== options.candidateVariant) continue;
        const key = JSON.stringify([run.pair, run.scenario]);
        const entry = pairs.get(key) || { pair: run.pair };
        entry[run.variant] = run.engineProcess;
        pairs.set(key, entry);
    }
    const metrics = {};
    for (const field of ['processCount', 'cpuMs', 'rssBytes']) {
        const values = [...pairs.values()].filter(
            (pair) => pair[options.baselineVariant] && pair[options.candidateVariant],
        );
        const effects = values
            .map((pair) => ({
                pair: pair.pair,
                baseline: pair[options.baselineVariant][field],
                candidate: pair[options.candidateVariant][field],
            }))
            .filter(({ baseline, candidate }) => Number.isFinite(baseline) && Number.isFinite(candidate));
        metrics[field] = {
            usedPairCount: effects.length,
            pairs: effects.map(({ pair, baseline, candidate }) => ({
                pair,
                baseline,
                candidate,
                absolute: candidate - baseline,
            })),
            absolute: summarizeDistribution(effects.map(({ baseline, candidate }) => candidate - baseline)),
        };
    }
    return metrics;
}

function summarizeThroughputEffects(pairs, getThroughput, options) {
    const effects = pairs
        .map(({ pair, baseline, candidate }) => {
            const baselineTps = getThroughput(baseline);
            const candidateTps = getThroughput(candidate);
            if (!finitePositive(baselineTps) || !finitePositive(candidateTps)) return null;
            const absoluteTps = candidateTps - baselineTps;
            return { pair, baselineTps, candidateTps, absoluteTps, relativePercent: (absoluteTps / baselineTps) * 100 };
        })
        .filter(Boolean);
    return {
        profile: options.profile,
        baselineVariant: options.baselineVariant,
        candidateVariant: options.candidateVariant,
        usedPairCount: effects.length,
        pairs: effects,
        absoluteTps: summarizeDistribution(effects.map((effect) => effect.absoluteTps)),
        relativePercent: summarizeDistribution(effects.map((effect) => effect.relativePercent)),
    };
}

module.exports = {
    summarizeSamples,
    summarizeRuns,
    comparePairedRuns,
    summarizeRunPhases,
    comparePairedLatencies,
    comparePairedSuites,
    summarizeDistribution,
    comparePairedProcessMetrics,
};
