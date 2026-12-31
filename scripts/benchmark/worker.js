'use strict';

const childProcess = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { buildWorkload } = require('./workloads');
const { summarizeSamples } = require('./stats');
const { installProbe } = require('./engineRpcProbe');
const execFile = promisify(childProcess.execFile);

function summarizeProcessSnapshot(roles, rows) {
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    const complete = roles.every(([, pid]) => {
        const row = byPid.get(pid);
        return row && Number.isFinite(row.cpuMs) && Number.isFinite(row.rssBytes);
    });
    return {
        count: roles.length,
        complete,
        roles: roles.map(([role, pid]) => ({ role, pid, ...(byPid.has(pid) ? byPid.get(pid) : { available: false }) })),
        cpuMs: complete ? roles.reduce((sum, [, pid]) => sum + byPid.get(pid).cpuMs, 0) : null,
        rssBytes: complete ? roles.reduce((sum, [, pid]) => sum + byPid.get(pid).rssBytes, 0) : null,
    };
}

/** Sample only known engine role PIDs; this runs outside timed tick loops. */
async function sampleEngineProcesses(world) {
    const roles = Object.entries(world?.server?.processes || {})
        .map(([role, child]) => [role, Number(child?.pid)])
        .filter(([, pid]) => Number.isInteger(pid) && pid > 0);
    if (!roles.length) return { count: 0, roles: [] };
    let rows = [];
    try {
        if (process.platform === 'win32') {
            const ids = roles.map(([, pid]) => pid).join(',');
            const script = `$ErrorActionPreference='Stop'; Get-Process -Id ${ids} | Select-Object Id,CPU,WorkingSet64 | ConvertTo-Json -Compress`;
            const { stdout } = await execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
                windowsHide: true,
            });
            const value = JSON.parse(stdout || '[]');
            rows = (Array.isArray(value) ? value : [value]).map(({ Id, CPU, WorkingSet64 }) => ({
                pid: Number(Id),
                cpuMs: Number(CPU || 0) * 1000,
                rssBytes: Number(WorkingSet64 || 0),
            }));
        } else {
            const { stdout } = await execFile('ps', [
                '-p',
                roles.map(([, pid]) => pid).join(','),
                '-o',
                'pid=,cputime=,rss=',
            ]);
            rows = stdout
                .trim()
                .split(/\r?\n/)
                .filter(Boolean)
                .map((line) => {
                    const match = line
                        .trim()
                        .match(/^(\d+)\s+(?:(\d+)-)?(\d{1,2}:)?(\d{2}):(\d{2})(?:\.(\d+))?\s+(\d+)$/);
                    if (!match) return null;
                    const [, pid, days = '0', hoursPart = '0:', minutes, seconds, fraction = '0', rssKb] = match;
                    const hours = Number(hoursPart.slice(0, -1));
                    const cpuMs =
                        (((Number(days) * 24 + hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000 +
                        Number(`0.${fraction}`) * 1000;
                    return { pid: Number(pid), cpuMs, rssBytes: Number(rssKb) * 1024 };
                })
                .filter(Boolean);
        }
    } catch {
        return summarizeProcessSnapshot(roles, []);
    }
    return summarizeProcessSnapshot(roles, rows);
}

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
    const fields = [
        'serverMs',
        'observationsMs',
        'afterTickMs',
        'finalizeMs',
        'eventLogRpcMs',
        'roomObjectReadMs',
        'runtimeDataMs',
        'codeReadMs',
    ];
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
    if (steps.some((step) => Object.hasOwn(step, 'codeReads'))) {
        phase.codeReads = steps.reduce((sum, step) => sum + step.codeReads, 0);
        phase.codeResponseBytes = steps.reduce((sum, step) => sum + step.codeResponseBytes, 0);
        phase.runtimeDataCalls = steps.reduce((sum, step) => sum + step.runtimeDataCalls, 0);
    }
    return phase;
}

/** Reads the engine preload's append-only, per-runtimeData.get measurements. */
function createCodeCacheProbe(filePath) {
    let offset = 0;
    return {
        read(gameTime) {
            let contents;
            try {
                contents = fs.readFileSync(filePath, 'utf8');
            } catch (error) {
                if (error.code === 'ENOENT')
                    return { codeReads: 0, codeResponseBytes: 0, runtimeDataMs: 0, codeReadMs: 0, runtimeDataCalls: 0 };
                throw error;
            }
            const appended = contents.slice(offset);
            offset = contents.length;
            const records = appended
                .split(/\r?\n/)
                .filter(Boolean)
                .map((line) => JSON.parse(line));
            const matching = records.filter((record) => record.gameTime === gameTime);
            return {
                codeReads: matching.reduce((sum, record) => sum + record.codeReads, 0),
                codeResponseBytes: matching.reduce((sum, record) => sum + record.codeResponseBytes, 0),
                runtimeDataMs: matching.reduce((sum, record) => sum + record.runtimeDataMs, 0),
                codeReadMs: matching.reduce((sum, record) => sum + record.codeReadMs, 0),
                runtimeDataCalls: matching.length,
            };
        },
    };
}

function createEngineRpcProbe(records, ticks) {
    const frames = {};
    const cpu = {};
    for (const record of records) {
        const role = record.role;
        cpu[role] = (cpu[role] || 0) + (record.cpuMicros || 0) / 1000;
        for (const [direction, values] of Object.entries(record.frames || {})) {
            const aggregate = (frames[direction] ||= { frames: 0, bytes: 0, byCodec: { json: 0, v8: 0 } });
            aggregate.frames += values.frames || 0;
            aggregate.bytes += values.bytes || 0;
            aggregate.byCodec.json += values.byCodec?.json || 0;
            aggregate.byCodec.v8 += values.byCodec?.v8 || 0;
        }
    }
    return {
        measuredTicks: ticks,
        cpuMsByProcess: Object.fromEntries(
            Object.entries(cpu).map(([role, cpuMs]) => [role, { cpuMs, cpuMsPerTick: cpuMs / ticks }]),
        ),
        framedBytes: Object.fromEntries(
            Object.entries(frames).map(([direction, values]) => [
                direction,
                { ...values, bytesPerTick: values.bytes / ticks },
            ]),
        ),
    };
}

function loadEngineRpcModule(frameworkRoot) {
    const { createRequire } = require('node:module');
    const rootRequire = createRequire(path.join(frameworkRoot, 'package.json'));
    const mockupRequire = createRequire(rootRequire.resolve('@cool-andre/screeps-server-mockup/package.json'));
    const driverRequire = createRequire(mockupRequire.resolve('@screeps/driver/package.json'));
    const commonRequire = createRequire(driverRequire.resolve('@screeps/common/package.json'));
    return commonRequire('./lib/rpc');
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
async function runSteps(world, count, steps, timing, checkpoint, eventLogRpc, roomObjectReads, afterStep) {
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
        const codeSample = afterStep ? await afterStep() : undefined;
        steps.push({ stepMs, ...timing.latest, ...rpcSample, ...roomObjectSample, ...codeSample });
        if ((i + 1) % 25 === 0) checkpoint();
    }
    return null;
}

function trackWindowsChildren(send, measureEngineRpc = false) {
    const probeChildren = new Map();
    const pending = new Map();
    let commandId = 0;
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
        if (measureEngineRpc) {
            const onMessage = (message) => {
                if (!message || !['benchmark:engine-rpc-ready', 'benchmark:engine-rpc-sample'].includes(message.type))
                    return;
                if (message.role && message.pid) probeChildren.set(message.pid, { child, role: message.role });
                const request = pending.get(message.commandId);
                if (!request || !request.expected.has(message.pid)) return;
                request.expected.delete(message.pid);
                request.responses.push(message);
                if (request.expected.size === 0) {
                    clearTimeout(request.timer);
                    pending.delete(message.commandId);
                    request.resolve({ responses: request.responses, missing: false });
                }
            };
            child.on('message', onMessage);
            child.once('exit', () => {
                probeChildren.delete(child.pid);
                for (const [id, request] of pending) {
                    if (!request.expected.delete(child.pid)) continue;
                    if (request.expected.size === 0) {
                        clearTimeout(request.timer);
                        pending.delete(id);
                        request.resolve({ responses: request.responses, missing: true });
                    }
                }
            });
        }
        return child;
    };
    return {
        restore() {
            childProcess.fork = fork;
        },
        async command(command) {
            if (!measureEngineRpc) return { responses: [], missing: true };
            const targets = [...probeChildren.values()];
            if (!targets.length) return { responses: [], missing: true };
            const id = ++commandId;
            return new Promise((resolve) => {
                const request = { expected: new Set(targets.map(({ child }) => child.pid)), responses: [], resolve };
                request.timer = setTimeout(() => {
                    pending.delete(id);
                    resolve({ responses: request.responses, missing: true });
                }, 5000);
                pending.set(id, request);
                for (const { child } of targets) {
                    try {
                        child.send({ type: 'benchmark:engine-rpc', command, commandId: id }, (error) => {
                            if (!error) return;
                            request.expected.delete(child.pid);
                            if (request.expected.size === 0) {
                                clearTimeout(request.timer);
                                pending.delete(id);
                                resolve({ responses: request.responses, missing: true });
                            }
                        });
                    } catch {
                        request.expected.delete(child.pid);
                    }
                }
                if (request.expected.size === 0) {
                    clearTimeout(request.timer);
                    pending.delete(id);
                    resolve({ responses: request.responses, missing: true });
                }
            });
        },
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
    const childTracker = trackWindowsChildren(send, options.measureEngineRpc);
    let world;
    let processStartSample;
    let processEndSample;
    let eventLogRpc;
    let roomObjectReads;
    let codeCacheProbe;
    let roomGuard;
    let engineRpcRecords = [];
    let mainRpcProbe;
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
        if (options.measureEngineRpc) {
            mainRpcProbe = installProbe({ role: 'main', rpcModule: loadEngineRpcModule(frameworkRoot), ipc: false });
        }
        inputs = {
            ...load.inputs,
            metrics,
            ...(options.measureCodeCache || options.measureEngineRpc
                ? { benchmarkSettings: { runnerThreads: 1 } }
                : {}),
        };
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
        if (options.measureEngineInProcess) processStartSample = await sampleEngineProcesses(world);
        if (!error) {
            if (options.measureEventLogRpc) eventLogRpc = trackEventLogRpc(world.server.common.storage.env);
            if (options.measureRoomObservations)
                roomObjectReads = trackRoomObjectReads(world.server.common.storage.db['rooms.objects']);
            if (options.measureCodeCache)
                codeCacheProbe = createCodeCacheProbe(path.join(process.cwd(), 'code-cache-probe.jsonl'));
            const startingGameTime = await load.readGameTime(world);
            const readCodeSample = codeCacheProbe
                ? async () => {
                      const sample = codeCacheProbe.read((await load.readGameTime(world)) - 1);
                      if (sample.runtimeDataCalls !== Object.keys(world.bots || {}).length) {
                          throw new Error('Code-cache probe missed one or more bot runtime data reads');
                      }
                      return sample;
                  }
                : undefined;
            const phasePlan = [
                ['first', 1],
                ['warmup', warmup],
                ...(codeCacheProbe ? [['postUpdate', 1]] : []),
                ['measured', ticks],
            ];
            for (const [phase, count] of phasePlan) {
                if (phase === 'postUpdate') {
                    stage = 'code-update';
                    await updateBenchmarkCode(world);
                    samples.postUpdate = [];
                }
                stage = phase;
                checkpoint();
                if (phase === 'measured' && options.measureEngineRpc) {
                    mainRpcProbe.start();
                    const started = await childTracker.command('start');
                    if (started.missing || !started.responses.length) throw new Error('RPC probe start barrier failed');
                }
                error = await runSteps(
                    world,
                    count,
                    samples[phase],
                    timing,
                    checkpoint,
                    eventLogRpc,
                    roomObjectReads,
                    readCodeSample,
                );
                if (phase === 'measured' && options.measureEngineRpc) {
                    const stopped = await childTracker.command('stop');
                    engineRpcRecords = stopped.responses
                        .filter((record) => record.type === 'benchmark:engine-rpc-sample')
                        .map(({ type: _type, commandId: _commandId, ...record }) => record);
                    engineRpcRecords.push(mainRpcProbe.stop());
                    if (stopped.missing || !engineRpcRecords.length) throw new Error('RPC probe stop barrier failed');
                    const rpcMeasurement = createEngineRpcProbe(engineRpcRecords, count);
                    const expectedCodec = options.optimizations.engineRpcV8 ? 'v8' : 'json';
                    const requiredRoles = ['main', 'runner', 'processor', 'storage'];
                    const directions = ['clientsToStorage', 'storageToClients'];
                    if (
                        requiredRoles.some((role) => !rpcMeasurement.cpuMsByProcess[role]) ||
                        directions.some(
                            (direction) =>
                                !rpcMeasurement.framedBytes[direction]?.frames ||
                                !rpcMeasurement.framedBytes[direction].byCodec[expectedCodec] ||
                                rpcMeasurement.framedBytes[direction].byCodec[expectedCodec === 'v8' ? 'json' : 'v8'],
                        )
                    ) {
                        throw new Error('RPC probe did not observe the selected codec in every required role');
                    }
                }
                if (error) break;
            }
            if (options.measureEngineInProcess) processEndSample = await sampleEngineProcesses(world);
            if (
                options.measureEngineInProcess &&
                Boolean(options.optimizations?.engineInProcess) !== Boolean(world.server.processes?.engine_session?.pid)
            ) {
                throw new Error('Requested engine process layout did not become effective');
            }
            if (error) {
                status = 'invalid';
            } else {
                stage = 'validation';
                checkpoint();
                const validationStart = performance.now();
                try {
                    validation = await load.validate(
                        world,
                        1 + warmup + ticks + (options.measureCodeCache ? 1 : 0),
                        startingGameTime,
                    );
                    if (options.measureCodeCache) {
                        const botCount = Object.keys(world.bots || {}).length;
                        const warmReadsPerTick = options.optimizations.engineCodeCache ? 0 : botCount;
                        const codeCacheBehavior = {};
                        for (const [phase, count] of phasePlan) {
                            const cold = phase === 'first' || phase === 'postUpdate';
                            const expectedReads = count * (cold ? botCount : warmReadsPerTick);
                            const codeReads = samples[phase].reduce((sum, step) => sum + step.codeReads, 0);
                            const codeResponseBytes = samples[phase].reduce(
                                (sum, step) => sum + step.codeResponseBytes,
                                0,
                            );
                            const validBytes = expectedReads === 0 ? codeResponseBytes === 0 : codeResponseBytes > 0;
                            if (codeReads !== expectedReads || !validBytes) {
                                throw new Error('Active code-cache behavior did not match the resolved switch');
                            }
                            codeCacheBehavior[phase] = { codeReads, codeResponseBytes, expectedReads };
                        }
                        for (const username of Object.keys(world.bots || {})) {
                            const memory = await world.readMemory(username);
                            if (memory.benchmarkCodeRevision !== 2)
                                throw new Error('Updated benchmark code did not execute');
                        }
                        validation.codeUpdateChecked = true;
                        validation.codeCacheBehavior = codeCacheBehavior;
                    }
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
                    if (options.measureRoomGuard && validation.valid) {
                        const { measureRoomGuard } = require('./roomGuardProbe');
                        const { createStorageAdapter } = require('../../src/lib/runtime/storageAdapter');
                        const { env } = createStorageAdapter(world.server);
                        roomGuard = await measureRoomGuard(env, world.server.getOpts().sitEngineEnvironment, ticks);
                        if (roomGuard.effective !== options.optimizations.engineRoomGuard || !roomGuard.valid) {
                            throw new Error('Unexpected accessible-room cache behavior');
                        }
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
        childTracker.restore();
        mainRpcProbe?.dispose();
    }
    return {
        ...progress(),
        ...(options.measureEngineInProcess && {
            engineProcess: {
                requested: Boolean(options.optimizations?.engineInProcess),
                effective: Boolean(world?.server?.processes?.engine_session?.pid),
                processCount: processEndSample?.count ?? processStartSample?.count ?? 0,
                roles: processEndSample?.roles ?? processStartSample?.roles ?? [],
                cpuMs:
                    processStartSample?.complete &&
                    processEndSample?.complete &&
                    Number.isFinite(processStartSample.cpuMs) &&
                    Number.isFinite(processEndSample.cpuMs)
                        ? Math.max(0, processEndSample.cpuMs - processStartSample.cpuMs)
                        : null,
                rssBytes: processEndSample?.complete ? processEndSample.rssBytes : null,
            },
        }),
        ...(options.measureEngineRpc && { engineRpc: createEngineRpcProbe(engineRpcRecords, ticks) }),
        ...(roomGuard && { roomGuard }),
        stage: status === 'ok' ? 'complete' : stage,
        status,
        error,
        validation,
    };
}

async function updateBenchmarkCode(world) {
    const collection = world.server.common.storage.db['users.code'];
    for (const bot of Object.values(world.bots || {})) {
        const code = await collection.findOne({ $and: [{ user: bot.id }, { activeWorld: true }] });
        if (!code) throw new Error('Active benchmark code record is missing');
        const modules = { ...(code.modules || {}) };
        const original = modules.main || '';
        modules.main = `${original}\nmodule.exports.loop = function () { Memory.benchmarkTick = Game.time; Memory.benchmarkCodeRevision = 2; };`;
        await collection.update(
            { _id: code._id },
            { $set: { modules, timestamp: Math.max(Date.now(), Number(code.timestamp || 0) + 1) } },
        );
    }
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

module.exports = {
    runWorker,
    runSteps,
    summarizePhase,
    trackRoomObjectReads,
    createCodeCacheProbe,
    createEngineRpcProbe,
    trackWindowsChildren,
    sampleEngineProcesses,
    summarizeProcessSnapshot,
};
