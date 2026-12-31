'use strict';

const fs = require('node:fs');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');
const { performance } = require('node:perf_hooks');
const { summarizeDistribution } = require('./stats');

const CONSUMERS = 4;

// Load the installed, fingerprint-checked driver with a private clock and
// cache. Avoid loading the runner's native state into the scenario worker.
function lookupFactory(settings, env, clock) {
    const file = require.resolve('@screeps/driver/lib/runtime/data');
    const load = createRequire(file);
    const initialize = compileFunction(fs.readFileSync(file, 'utf8') + '\nreturn getAccessibleRooms;', [
        'require',
        'exports',
        'process',
        'Date',
    ]);
    const common = { storage: { env }, configManager: { config: {} } };
    function driverRequire(name) {
        if (name === '@screeps/common') return common;
        if (name.startsWith('../')) return {};
        return load(name);
    }
    return () => initialize(driverRequire, {}, { env: settings }, clock);
}

/**
 * Exercise the real storage connection after game validation. Change the
 * list between reads so a stale but well-formed TTL response is detectable.
 * Measure batches separately from full ticks, excluding writes and setup.
 *
 * @param {import('../../src/lib/runtime/storageAdapter').EnvFacade} env
 * @param {Record<string, '0'|'1'>} settings Engine settings supplied at server launch
 * @param {number} repetitions Number of fresh caches to measure
 */
async function measureRoomGuard(env, settings, repetitions) {
    const effective = settings.SIT_OPT_ENGINE_ROOM_GUARD === '1';
    const key = env.keys.ACCESSIBLE_ROOMS;
    const original = await env.get(key);
    if (!JSON.parse(original)?.length) throw new Error('Expected a non-empty accessible-room list');

    let now = 100000;
    let batchReads = 0;
    const createLookup = lookupFactory(
        settings,
        {
            keys: env.keys,
            get(name) {
                if (name !== key) throw new Error('Unexpected room lookup');
                batchReads++;
                return env.get(name);
            },
        },
        { now: () => now },
    );
    const phases = {};
    let valid = true;
    async function batch(lookup, phase, expected) {
        const sample = (phases[phase] ??= { durations: [], reads: 0, errors: 0 });
        batchReads = 0;
        const start = performance.now();
        const results = await Promise.all(Array.from({ length: CONSUMERS }, () => lookup()));
        sample.durations.push(performance.now() - start);
        const errors = results.filter((result) => result !== expected).length;
        sample.reads += batchReads;
        sample.errors += errors;
        const warm = phase === 'warm';
        if (batchReads !== (warm ? 0 : 1) || errors !== (effective || warm ? 0 : CONSUMERS - 1)) valid = false;
    }

    for (let i = 0; i < repetitions; i++) {
        const lookup = createLookup();
        await batch(lookup, 'cold', original);
        now += 60000;
        await batch(lookup, 'warm', original);
        try {
            await env.set(key, '[]');
            now++;
            await batch(lookup, 'expired', '[]');
        } finally {
            await env.set(key, original);
        }
    }
    const result = { effective, valid, consumers: CONSUMERS };
    for (const [phase, { durations, reads, errors }] of Object.entries(phases)) {
        const { count, p50, p95 } = summarizeDistribution(durations);
        result[phase] = { count, reads, errors, errorRate: errors / (count * CONSUMERS), p50Ms: p50, p95Ms: p95 };
    }
    return result;
}

module.exports = { measureRoomGuard };
