'use strict';

const childProcess = require('node:child_process');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { buildWorkload } = require('./workloads');
const { summarizeSamples } = require('./stats');

function openEngineWorld(frameworkRoot, options, onTickTimings) {
    const { initializeWorld } = require(path.join(frameworkRoot, 'src/lib/orchestration/initializeWorld'));
    return initializeWorld(options, ({ server, adapter, bots, report, roomStatus, helpers, release, engineWatch }) => ({
        server,
        adapter,
        bots,
        report,
        rooms: roomStatus,
        ...helpers,
        dispose: release,
        async tick() {
            const start = onTickTimings && performance.now();
            await engineWatch.race(server.tick());
            if (onTickTimings) onTickTimings({ serverMs: performance.now() - start });
            report.ticksRun++;
        },
    }));
}

function summarizePhase(steps) {
    const fields = ['serverMs', 'observationsMs', 'afterTickMs', 'finalizeMs', 'eventLogRpcMs', 'roomObjectReadMs'];
    const detail = Object.fromEntries(
        fields
            .filter((field) => steps.some((step) => Object.hasOwn(step, field)))
            .map((field) => [field, summarizeSamples(steps.map((step) => step[field]))]),
    );
    const phase = { ...summarizeSamples(steps.map((step) => step.stepMs)), detail };
    if (steps.some((step) => Object.hasOwn(step, 'eventLogRpcMs'))) {
        phase.eventLogRpc = {
            hget: steps.reduce((sum, step) => sum + step.hget, 0),
            hmget: steps.reduce((sum, step) => sum + step.hmget, 0),
        };
    }
    if (steps.some((step) => Object.hasOwn(step, 'roomObjectReads'))) {
        phase.roomObjectReads = steps.reduce((sum, step) => sum + step.roomObjectReads, 0);
        phase.roomObjectResponseBytes = steps.reduce((sum, step) => sum + step.roomObjectResponseBytes, 0);
    }
    return phase;
}

/** Times rooms.objects reads and estimates returned JSON payload size per tick. */
function trackRoomObjectReads(collection) {
    const methods = { find: collection.find, findOne: collection.findOne };
    let active;
    for (const [name, method] of Object.entries(methods)) {
        collection[name] = async function (...args) {
            const sample = active;
            if (!sample) return method.apply(this, args);
            sample.roomObjectReads++;
            const start = performance.now();
            let readMs;
            try {
                const result = await method.apply(this, args);
                readMs = performance.now() - start;
                sample.roomObjectReadMs += readMs;
                sample.roomObjectResponseBytes += Buffer.byteLength(JSON.stringify(result) ?? 'null');
                return result;
            } finally {
                if (readMs === undefined) sample.roomObjectReadMs += performance.now() - start;
            }
        };
    }
    return {
        start() {
            active = { roomObjectReads: 0, roomObjectResponseBytes: 0, roomObjectReadMs: 0 };
        },
        finish() {
            const sample = active;
            active = undefined;
            return sample;
        },
        restore() {
            Object.assign(collection, methods);
        },
    };
}

/**
 * Time only ROOM_EVENT_LOG storage round trips. The worker owns these wrappers
 * and activates them only during a headless tick, excluding validation reads.
 */
function trackEventLogRpc(env) {
    const methods = { hget: env.hget, hmget: env.hmget };
    let active;
    let fallbackTicks = 0;
    for (const [name, method] of Object.entries(methods)) {
        env[name] = async function (key, ...args) {
            const sample = active;
            if (!sample || key !== env.keys.ROOM_EVENT_LOG) return method.call(this, key, ...args);
            sample[name]++;
            const start = performance.now();
            try {
                return await method.call(this, key, ...args);
            } finally {
                sample.eventLogRpcMs += performance.now() - start;
            }
        };
    }
    return {
        start() {
            active = { hget: 0, hmget: 0, eventLogRpcMs: 0 };
        },
        finish() {
            const sample = active;
            active = undefined;
            if (sample.hget > 0 && sample.hmget > 0) fallbackTicks++;
            return sample;
        },
        get fallbackTicks() {
            return fallbackTicks;
        },
        restore() {
            Object.assign(env, methods);
        },
    };
}

/** Times only the call to advance the world. Checkpoints and validation stay outside the samples. */
async function runSteps(world, count, steps, timing, checkpoint, eventLogRpc, roomObjectReads) {
    for (let i = 0; i < count; i++) {
        const tick = world.report.ticksRun;
        timing.latest = null;
        eventLogRpc?.start();
        roomObjectReads?.start();
        const start = performance.now();
        let stepMs;
        let rpcSample;
        let roomObjectSample;
        try {
            await world.tick();
            stepMs = performance.now() - start;
        } finally {
            rpcSample = eventLogRpc?.finish();
            roomObjectSample = roomObjectReads?.finish();
        }
        if (world.report.ticksRun !== tick + 1) return 'TICK_COUNT';
        if (world.report.errors.length) return 'BOT_ERROR';
        if (world.report.frameworkWarnings.length) return 'OBSERVATION_ERROR';
        if (timing.required && !timing.latest) return 'DETAILED_TIMING_UNAVAILABLE';
        steps.push({ stepMs, ...timing.latest, ...rpcSample, ...roomObjectSample });
        if ((i + 1) % 25 === 0) checkpoint();
    }
    return null;
}

function trackWindowsChildren(send) {
    if (process.platform !== 'win32') return () => {};
    // The parent can still clean up known server children if the worker exits
    // before taskkill can discover its process tree, including during setup.
    const fork = childProcess.fork;
    childProcess.fork = (...args) => {
        const child = fork(...args);
        if (child.pid) {
            const notify = (active) => send({ type: 'benchmark:child', pid: child.pid, active });
            notify(true);
            child.once('exit', () => notify(false));
        }
        return child;
    };
    return () => {
        childProcess.fork = fork;
    };
}

async function runWorker(options, send) {
    const { frameworkRoot, mode, workload, bundlePath, warmup, ticks, metrics, timing: timingMode } = options;
    const samples = { first: [], warmup: [], measured: [] };
    const timing = { required: timingMode === 'detailed' };
    const onTickTimings = timing.required
        ? (latest) => {
              timing.latest = latest;
          }
        : undefined;
    const phases = {};
    const start = performance.now();
    const restoreFork = trackWindowsChildren(send);
    let world;
    let eventLogRpc;
    let roomObjectReads;
    let inputs;
    let validation;
    let stage = 'setup';
    let status = 'error';
    let error = null;
    let failedStepTicks = 0;
    const progress = () => ({
        inputs,
        stage,
        completedTicks: world?.report.ticksRun ?? 0,
        failedStepTicks,
        ...(eventLogRpc && { eventLogFallbackTicks: eventLogRpc.fallbackTicks }),
        phases: {
            ...phases,
            ...Object.fromEntries(Object.entries(samples).map(([name, steps]) => [name, summarizePhase(steps)])),
        },
    });
    const checkpoint = () => send({ type: 'benchmark:checkpoint', result: progress() });

    try {
        const load = buildWorkload({ workload, bundlePath, frameworkRoot });
        inputs = { ...load.inputs, metrics };
        const worldOptions = {
            ...load.worldOptions,
            cacheDir: path.resolve('cache'),
            distDir: process.cwd(),
            roomFixturesDir: process.cwd(),
            memoryFixturesDir: process.cwd(),
            metrics,
            profiling: false,
            optimizations: options.optimizations,
        };
        if (mode === 'viewer') {
            const { createBenchmarkInterceptor } = require('./viewer');
            worldOptions.tickInterceptor = createBenchmarkInterceptor({
                frameworkRoot,
                optimizations: options.optimizations,
            });
        }
        if (mode === 'engine') {
            world = await openEngineWorld(frameworkRoot, worldOptions, onTickTimings);
        } else {
            const { createWorld, createWorldWithTimings } = require(
                path.join(frameworkRoot, 'src/lib/orchestration/world'),
            );
            if (onTickTimings && !createWorldWithTimings) {
                error = 'DETAILED_TIMING_UNAVAILABLE';
            } else {
                world = await (onTickTimings
                    ? createWorldWithTimings(worldOptions, onTickTimings)
                    : createWorld(worldOptions));
            }
        }
        phases.setupMs = performance.now() - start;
        if (!error) {
            if (options.measureEventLogRpc) eventLogRpc = trackEventLogRpc(world.server.common.storage.env);
            if (options.measureRoomObservations)
                roomObjectReads = trackRoomObjectReads(world.server.common.storage.db['rooms.objects']);
            const startingGameTime = await load.readGameTime(world);
            for (const [phase, count] of [
                ['first', 1],
                ['warmup', warmup],
                ['measured', ticks],
            ]) {
                stage = phase;
                checkpoint();
                error = await runSteps(world, count, samples[phase], timing, checkpoint, eventLogRpc, roomObjectReads);
                if (error) break;
            }
            if (error) {
                status = 'invalid';
            } else {
                stage = 'validation';
                checkpoint();
                const validationStart = performance.now();
                try {
                    validation = await load.validate(world, 1 + warmup + ticks, startingGameTime);
                    if (options.measureRoomObservations && validation.valid) {
                        validation.roomReport = {
                            finalRcl: Object.fromEntries(
                                Object.entries(world.report.finalRcl).sort(([a], [b]) => a.localeCompare(b)),
                            ),
                            roomMetrics: Object.fromEntries(
                                Object.entries(world.report.metrics.rooms).sort(([a], [b]) => a.localeCompare(b)),
                            ),
                        };
                    }
                    status = validation.valid ? 'ok' : 'invalid';
                    if (!validation.valid) error = validation.error || 'GAME_STATE_INVALID';
                } finally {
                    phases.validationMs = performance.now() - validationStart;
                }
            }
        }
    } catch (failure) {
        status = stage === 'validation' ? 'invalid' : 'error';
        error = failure.code === 'ENGINE_CRASH' ? 'ENGINE_CRASH' : `${stage.toUpperCase()}_FAILED`;
    } finally {
        eventLogRpc?.restore();
        roomObjectReads?.restore();
        failedStepTicks =
            (world?.report.ticksRun ?? 0) - Object.values(samples).reduce((sum, steps) => sum + steps.length, 0);
        if (world) {
            const teardownStart = performance.now();
            send({ type: 'benchmark:checkpoint', result: { ...progress(), stage: 'teardown' } });
            try {
                await world.dispose();
            } catch {
                status = 'error';
                error = 'TEARDOWN_FAILED';
                stage = 'teardown';
            } finally {
                phases.teardownMs = performance.now() - teardownStart;
            }
        }
        restoreFork();
    }
    return { ...progress(), stage: status === 'ok' ? 'complete' : stage, status, error, validation };
}

if (require.main === module) {
    function send(message) {
        if (process.connected) process.send(message, () => {});
    }

    process.once('message', async ({ type, options }) => {
        if (type !== 'benchmark:start') {
            process.exitCode = 1;
            process.disconnect();
            return;
        }
        const result = await runWorker(options, send);
        if (process.connected) {
            process.send({ type: 'benchmark:result', result }, () => process.disconnect());
        }
    });
}

module.exports = { runWorker, runSteps, summarizePhase, trackRoomObjectReads };
