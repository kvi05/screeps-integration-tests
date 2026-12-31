'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { LEGACY_OPTIMIZATIONS } = require('../../src/lib/config/optimizations');
const { launchWorker } = require('./launcher');
const {
    summarizeRuns,
    summarizeRunPhases,
    comparePairedRuns,
    comparePairedLatencies,
    comparePairedSuites,
    summarizeDistribution,
    comparePairedProcessMetrics,
} = require('./stats');

const ROOT = path.resolve(__dirname, '../..');
const DEPENDENCIES = [
    'screeps',
    '@screeps/engine',
    '@screeps/storage',
    '@screeps/common',
    '@screeps/driver',
    'isolated-vm',
];
const MOCKUP = '@cool-andre/screeps-server-mockup';

async function sourceDigest(root, sources) {
    const hash = createHash('sha256');
    for (const dir of sources) {
        const files = await fs.readdir(path.join(root, dir), { recursive: true });
        for (const file of files.sort()) {
            const relative = file.split(path.sep).join('/');
            if (!relative.endsWith('.js') || /^(client|dist|node_modules)\//.test(relative)) continue;
            hash.update(`${dir}/${relative}\0`);
            const contents = await fs.readFile(path.join(root, dir, file), 'utf8');
            hash.update(contents.replaceAll('\r\n', '\n'));
            hash.update('\0');
        }
    }
    return hash.digest('hex');
}

function runtimeDigest(root = ROOT) {
    return sourceDigest(root, ['src/lib', 'src/constants']);
}

async function checkout(root, profile) {
    const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
    const rev = git('rev-parse', 'HEAD');
    const changes = git('status', '--porcelain', '--untracked-files=no');
    const load = createRequire(path.join(root, 'package.json'));
    const mockupManifest = load.resolve(`${MOCKUP}/package.json`);
    const mockupRequire = createRequire(mockupManifest);
    const driverRequire = createRequire(mockupRequire.resolve('@screeps/driver/package.json'));
    const dependencies = { [MOCKUP]: load(mockupManifest).version };
    for (const name of DEPENDENCIES) {
        const loadPackage = name === 'isolated-vm' ? driverRequire : mockupRequire;
        dependencies[name] = loadPackage(`${name}/package.json`).version;
    }
    return {
        revision: rev.status === 0 ? rev.stdout.trim() : null,
        trackedChanges: changes.status === 0 ? Boolean(changes.stdout.trim()) : null,
        runtimeSha256: await runtimeDigest(root),
        ...(['viewer', 'viewer-objects', 'viewer-sse'].includes(profile)
            ? { viewerSha256: await sourceDigest(root, ['src/tools/viewer']) }
            : {}),
        sit: load('./package.json').version,
        dependencies,
    };
}

function planSeries(options) {
    const { profile, workloads, runs, candidate, metricsEvery } = options;
    const settings = ['room-observations', 'viewer-sse'].includes(profile) ? [0, 1, 3] : [metricsEvery];
    const matrix = workloads.flatMap((workload) =>
        settings.map((setting) => {
            if (profile === 'viewer-sse') {
                const clientCount = setting;
                return {
                    key: `${profile}/${workload}/clients-${clientCount}`,
                    workload,
                    clientCount,
                    metrics: { rooms: false, bots: false, every: 0 },
                    variants: [false, true].map((viewerSingleSseSerialization) => ({
                        id: viewerSingleSseSerialization ? 'shared-serialization' : 'per-client-serialization',
                        mode: 'viewer',
                        frameworkRoot: ROOT,
                        optimizations: { ...options.optimizations, viewerSingleSseSerialization },
                    })),
                };
            }
            if (profile === 'code-cache') {
                return {
                    key: `${profile}/${workload}`,
                    workload,
                    metrics: { rooms: false, bots: false, every: 0 },
                    variants: [false, true].map((engineCodeCache) => ({
                        id: engineCodeCache ? 'cached' : 'uncached',
                        mode: 'headless',
                        frameworkRoot: ROOT,
                        optimizations: { ...options.optimizations, engineCodeCache, engineRpcV8: false },
                    })),
                };
            }
            if (profile === 'engine-rpc') {
                return {
                    key: `${profile}/${workload}`,
                    workload,
                    metrics: { rooms: false, bots: false, every: 0 },
                    variants: [false, true].map((engineRpcV8) => ({
                        id: engineRpcV8 ? 'v8' : 'json',
                        mode: 'headless',
                        frameworkRoot: ROOT,
                        optimizations: {
                            ...options.optimizations,
                            engineCodeCache: false,
                            engineInProcess: false,
                            engineRpcV8,
                        },
                    })),
                };
            }
            if (profile === 'room-guard') {
                return {
                    key: `${profile}/${workload}`,
                    workload,
                    metrics: { rooms: false, bots: false, every: 0 },
                    variants: [false, true].map((engineRoomGuard) => ({
                        id: engineRoomGuard ? 'guarded' : 'legacy',
                        mode: 'headless',
                        frameworkRoot: ROOT,
                        optimizations: { ...options.optimizations, engineRoomGuard },
                    })),
                };
            }
            if (profile === 'engine-in-process') {
                const base = { ...LEGACY_OPTIMIZATIONS };
                return {
                    key: `${profile}/${workload}`,
                    workload,
                    metrics: { rooms: false, bots: false, every: 0 },
                    variants: [false, true].map((engineInProcess) => ({
                        id: engineInProcess ? 'in-process' : 'multi-process',
                        mode: 'headless',
                        frameworkRoot: ROOT,
                        optimizations: { ...base, engineInProcess },
                    })),
                };
            }
            const every = setting;
            const key = `${profile}/${workload}${profile === 'room-observations' ? `/metrics-${every || 'off'}` : ''}`;
            const mode = ['engine', 'viewer'].includes(profile) ? profile : 'headless';
            const metrics = { rooms: every > 0, bots: every > 0, every };
            if (profile === 'event-logs') {
                return {
                    key,
                    workload,
                    metrics,
                    variants: [false, true].map((batchEventLogs) => ({
                        id: batchEventLogs ? 'hmget' : 'hget',
                        mode,
                        frameworkRoot: ROOT,
                        optimizations: { ...options.optimizations, batchEventLogs },
                    })),
                };
            }
            if (profile === 'baseline') {
                return {
                    key,
                    workload,
                    metrics,
                    variants: [
                        { id: 'engine', mode: 'engine', frameworkRoot: ROOT },
                        { id: 'sit', mode: 'headless', frameworkRoot: ROOT },
                    ],
                };
            }
            if (profile === 'room-observations') {
                return {
                    key,
                    workload,
                    metrics,
                    variants: [false, true].map((batchRoomObservations) => ({
                        id: batchRoomObservations ? 'batched' : 'legacy',
                        mode: 'headless',
                        frameworkRoot: ROOT,
                        optimizations: { ...options.optimizations, batchRoomObservations },
                    })),
                };
            }
            if (profile === 'viewer-objects') {
                return {
                    key,
                    workload,
                    metrics,
                    variants: [false, true].map((viewerSharedObjectRead) => ({
                        id: viewerSharedObjectRead ? 'shared-read' : 'separate-reads',
                        mode: 'viewer',
                        frameworkRoot: ROOT,
                        optimizations: { ...options.optimizations, viewerSharedObjectRead },
                    })),
                };
            }
            const variants = [{ id: 'baseline', mode, frameworkRoot: ROOT }];
            if (candidate) variants.push({ id: 'candidate', mode, frameworkRoot: candidate });
            return { key, workload, metrics, variants };
        }),
    );
    const trials = matrix.flatMap((group) =>
        Array.from({ length: runs }, (_, index) => {
            const ordered = index % 2 === 0 ? group.variants : group.variants.toReversed();
            return ordered.map((variant) => ({ group, variant, pair: index + 1 }));
        }).flat(),
    );
    return { matrix, trials };
}

function fingerprintValidation(result) {
    if (!result.validation?.observation) return result;
    const { observation, roomReport, ...validation } = result.validation;
    const gameStateSha256 = createHash('sha256').update(JSON.stringify(observation)).digest('hex');
    const roomReportSha256 = roomReport
        ? createHash('sha256').update(JSON.stringify(roomReport)).digest('hex')
        : undefined;
    return {
        ...result,
        validation: { ...validation, gameStateSha256, ...(roomReportSha256 ? { roomReportSha256 } : {}) },
    };
}

async function runOne(trial, scenario, options, tempRoot, signal) {
    const { group, variant, pair } = trial;
    const workerOptions = {
        frameworkRoot: variant.frameworkRoot,
        mode: variant.mode,
        workload: group.workload,
        bundlePath: options.bundlePath,
        warmup: options.warmup,
        ticks: options.ticks,
        timing: options.timing,
        metrics: group.metrics,
        optimizations: variant.optimizations ?? options.optimizations,
        measureEventLogRpc: options.profile === 'event-logs',
        measureRoomObservations: ['room-observations', 'viewer-objects'].includes(options.profile),
        measureCodeCache: options.profile === 'code-cache',
        measureEngineRpc: options.profile === 'engine-rpc',
        measureEngineInProcess: options.profile === 'engine-in-process',
        measureRoomGuard: options.profile === 'room-guard',
    };
    let runDir;
    let viewer;
    let result;
    let stage = 'setup';
    try {
        runDir = await fs.mkdtemp(path.join(tempRoot, 'run-'));
        if (variant.mode === 'viewer') {
            stage = 'viewer-setup';
            const { createViewerBenchmark } = require('./viewer');
            viewer = await createViewerBenchmark({
                ...workerOptions,
                clientCount: group.clientCount,
                measureSseFanout: options.profile === 'viewer-sse',
                cacheDir: runDir,
                connectTimeoutMs: Math.min(options.timeoutMs, 5000),
                signal,
            });
        }
        stage = 'worker';
        const launched = await launchWorker({
            options: workerOptions,
            runDir,
            timeoutMs: options.timeoutMs,
            signal,
            onMessage: viewer?.onWorkerMessage,
        });
        result =
            launched.status === 'ok'
                ? { ...launched.result, wallMs: launched.wallMs }
                : {
                      ...launched.checkpoint,
                      status: launched.status,
                      error: launched.error ?? launched.status.toUpperCase(),
                      wallMs: launched.wallMs,
                  };
        if (viewer) {
            stage = 'viewer-delivery';
            result.viewer = await viewer.finish(result.status === 'ok' ? Math.min(options.timeoutMs, 5000) : 0, signal);
            if (!result.viewer.complete && result.status === 'ok') {
                result.status = signal.aborted ? 'interrupted' : 'invalid';
                result.error = signal.aborted ? 'INTERRUPTED' : 'VIEWER_FRAME_DELIVERY';
                result.stage = stage;
            }
        }
    } catch {
        result = {
            ...result,
            stage,
            status: signal.aborted ? 'interrupted' : 'error',
            error: `${stage.toUpperCase()}_FAILED`,
        };
    } finally {
        try {
            try {
                await viewer?.close();
            } finally {
                if (runDir) await removeTemporaryDirectory(runDir);
            }
        } catch {
            result = { ...result, stage: 'cleanup', status: 'error', error: 'RUN_CLEANUP_FAILED' };
        }
    }
    return fingerprintValidation({
        profile: group.key,
        workload: group.workload,
        variant: variant.id,
        mode: variant.mode,
        ...(group.clientCount === undefined ? {} : { clientCount: group.clientCount }),
        pair,
        scenario,
        expectedTicks: 1 + options.warmup + options.ticks + (options.profile === 'code-cache' ? 1 : 0),
        optimizations: {
            requested: workerOptions.optimizations,
            effective:
                variant.frameworkRoot === ROOT && result.completedTicks > 0
                    ? {
                          ...LEGACY_OPTIMIZATIONS,
                          engineRpcV8: workerOptions.optimizations.engineRpcV8,
                          engineCodeCache: workerOptions.optimizations.engineCodeCache,
                          engineInProcess: workerOptions.optimizations.engineInProcess,
                          engineRoomGuard: result.roomGuard?.effective ?? workerOptions.optimizations.engineRoomGuard,
                          batchEventLogs: variant.mode !== 'engine' && workerOptions.optimizations.batchEventLogs,
                          batchRoomObservations:
                              variant.mode !== 'engine' && workerOptions.optimizations.batchRoomObservations,
                          viewerSharedObjectRead:
                              variant.mode === 'viewer' && workerOptions.optimizations.viewerSharedObjectRead,
                          ...(variant.mode === 'viewer'
                              ? {
                                    viewerSingleSseSerialization:
                                        workerOptions.optimizations.viewerSingleSseSerialization,
                                }
                              : {}),
                      }
                    : null,
        },
        ...result,
    });
}

function removeTemporaryDirectory(dir) {
    return fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function checkReproducibility(runs) {
    const byProfile = Map.groupBy(
        runs.filter((run) => run.status === 'ok' && run.validation?.gameStateSha256),
        (run) => run.profile,
    );
    for (const group of byProfile.values()) {
        if (
            new Set(
                group.map((run) =>
                    JSON.stringify([run.validation.gameStateSha256, run.validation.roomReportSha256 ?? null]),
                ),
            ).size > 1
        ) {
            for (const run of group) {
                run.status = 'invalid';
                run.stage = 'validation';
                run.error = 'GAME_STATE_MISMATCH';
            }
        }
    }
}

function summarizeSeries(matrix, runs, suites) {
    const comparisons = matrix
        .filter(({ variants }) => variants.length === 2)
        .map(({ key, variants }) => {
            const pair = { profile: key, baselineVariant: variants[0].id, candidateVariant: variants[1].id };
            if (suites.length)
                return {
                    ...comparePairedSuites(suites, pair),
                    latency: comparePairedLatencies(runs, pair).metrics,
                    ...(runs.some((run) => run.engineProcess) && {
                        engineProcess: comparePairedProcessMetrics(runs, pair),
                    }),
                };
            return {
                ...comparePairedRuns(runs, pair),
                latency: comparePairedLatencies(runs, pair).metrics,
                ...(runs.some((run) => run.engineProcess) && {
                    engineProcess: comparePairedProcessMetrics(runs, pair),
                }),
            };
        });
    const processSummaries = runs.some((run) => run.engineProcess)
        ? Array.from(
              runs
                  .reduce((groups, run) => {
                      if (!run.engineProcess) return groups;
                      const key = JSON.stringify([run.profile, run.variant]);
                      if (!groups.has(key))
                          groups.set(key, { profile: run.profile, variant: run.variant, samples: [] });
                      groups.get(key).samples.push(run.engineProcess);
                      return groups;
                  }, new Map())
                  .values(),
              (group) => ({
                  profile: group.profile,
                  variant: group.variant,
                  processCount: summarizeDistribution(group.samples.map(({ processCount }) => processCount)),
                  cpuMs: summarizeDistribution(group.samples.map(({ cpuMs }) => cpuMs).filter(Number.isFinite)),
                  rssBytes: summarizeDistribution(
                      group.samples.map(({ rssBytes }) => rssBytes).filter(Number.isFinite),
                  ),
              }),
          )
        : undefined;
    return {
        summaries: summarizeRuns(runs),
        phaseSummaries: summarizeRunPhases(runs),
        comparisons,
        ...(processSummaries && { processSummaries }),
    };
}

async function runSeries(options, signal, log) {
    const { matrix, trials } = planSeries(options);
    const revisions = {};
    try {
        revisions.baseline = await checkout(ROOT, options.profile);
        if (options.candidate) revisions.candidate = await checkout(options.candidate, options.profile);
    } catch {
        throw new Error('Could not inspect an installed checkout. Run npm run setup in each checkout.');
    }
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sit-benchmark-')).catch(() => {
        throw new Error('Could not create the benchmark temporary directory.');
    });
    const startedAt = new Date().toISOString();
    const runs = [];
    const batches = [];
    try {
        // Freeze a local input once so a build during the series cannot switch
        // versions between a baseline world and its candidate.
        let bundlePath;
        if (options.bundlePath && !signal.aborted) {
            bundlePath = path.join(tempRoot, 'main.js');
            await fs.copyFile(options.bundlePath, bundlePath).catch(() => {
                throw new Error('Could not read the file supplied with --bundle.');
            });
        }
        const workerSettings = { ...options, bundlePath };
        for (const trial of trials) {
            if (signal.aborted) break;
            const { group, variant, pair } = trial;
            const start = performance.now();
            const pending = Array.from({ length: options.scenarios }, (_, index) => index + 1).values();
            const completed = [];
            await Promise.all(
                Array.from({ length: Math.min(options.jobs, options.scenarios) }, async () => {
                    for (const scenario of pending) {
                        if (signal.aborted) break;
                        const run = await runOne(trial, scenario, workerSettings, tempRoot, signal);
                        completed.push(run);
                        log(
                            `[benchmark] ${group.key} ${variant.id}, run ${pair}/${options.runs}, world ${scenario}: ${run.status}${run.error ? ` (${run.error})` : ''}`,
                        );
                    }
                }),
            );
            runs.push(...completed.sort((a, b) => a.scenario - b.scenario));
            if (['suite', 'engine-in-process'].includes(options.profile)) {
                batches.push({
                    profile: group.key,
                    variant: variant.id,
                    pair,
                    wallMs: performance.now() - start,
                    runs: completed,
                });
            }
        }
    } finally {
        await removeTemporaryDirectory(tempRoot).catch(() => {
            throw new Error('Could not remove the benchmark temporary directory.');
        });
    }
    checkReproducibility(runs);
    const suites = batches.map(({ runs: worlds, ...batch }) => {
        const successfulWorlds = worlds.filter((run) => run.status === 'ok').length;
        const complete = successfulWorlds === options.scenarios;
        const completedTicks = worlds.reduce((sum, run) => sum + (run.completedTicks ?? 0), 0);
        return {
            ...batch,
            expectedWorlds: options.scenarios,
            successfulWorlds,
            completedTicks,
            complete,
            endToEndTps: complete ? (completedTicks * 1000) / batch.wallMs : null,
        };
    });
    return {
        schemaVersion: 1,
        startedAt,
        host: {
            node: process.version,
            v8: process.versions.v8,
            os: os.platform(),
            osRelease: os.release(),
            arch: os.arch(),
            cpu: os.cpus()[0]?.model,
            logicalCpus: os.cpus().length,
        },
        revisions,
        settings: {
            profile: options.profile,
            workloads: options.workloads,
            runsPerVariant: options.runs,
            warmupTicks: options.warmup,
            measuredTicks: options.ticks,
            timeoutMs: options.timeoutMs,
            timing: options.timing,
            metricsEvery: options.metricsEvery,
            jobs: options.jobs,
            scenariosPerRun: options.scenarios,
            localBundle: Boolean(options.bundlePath),
            candidateCheckout: Boolean(options.candidate),
            optimizations: { requested: options.optimizations },
        },
        plannedRuns: trials.length * options.scenarios,
        interrupted: signal.aborted,
        runs,
        ...summarizeSeries(matrix, runs, suites),
        suites,
    };
}

module.exports = { planSeries, runSeries, summarizeSeries, runtimeDigest };
