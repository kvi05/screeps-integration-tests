'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { runViewerMode } = require('../src/tools/viewer/runViewerMode');
const { LEGACY_OPTIMIZATIONS, optimizationEnvironment } = require('../src/lib/config/optimizations');

afterEach(() => jest.restoreAllMocks());

test.each([['--help'], ['demo']])('%s keeps Viewer modules out of the parent', (arg) => {
    // Stop at the fork boundary so this unit test never needs a live engine.
    const probe = [
        "require('node:child_process').fork = (_, args, { env }) => { console.log('fork', env.SIT_OPT_ENGINE_RPC_V8); process.exit(0) }",
        "require('./src/lib/runtime/engineSnapshot').ensureEngineSnapshotCompat = () => {}",
        "process.on('exit', () => console.log('viewer modules:', Object.keys(require.cache).filter(p => p.split(require('path').sep).includes('viewer'))))",
        "require('./bin/screeps-integration-tests')",
    ].join('\n');
    const output = execFileSync(process.execPath, ['-e', probe, '--', 'sit', arg], {
        encoding: 'utf8',
        env: {
            ...process.env,
            ...optimizationEnvironment({
                ...LEGACY_OPTIMIZATIONS,
                engineRpcV8: true,
                viewerSingleSseSerialization: true,
            }),
        },
    });
    expect(output).toContain('viewer modules: []');
    if (arg === 'demo') expect(output).toContain('fork 1');
    if (arg === '--help') expect(output).toContain('SIT_OPT_ENGINE_RPC_V8');
});

const config = { scenariosDir: 'scenarios', only: 'smoke-empty', jobs: 1, viewerOptions: { replayBuffer: 3 } };

function session() {
    const ui = {
        port: 1234,
        close: jest.fn(),
        updateStatus: jest.fn(),
        broadcastStart: jest.fn(),
        broadcastScenarioResult: jest.fn(),
        broadcastEnd: jest.fn(),
        broadcast: jest.fn(),
        broadcastScenarioStatus: jest.fn(),
    };
    const jobs = [];
    const deps = {
        startServer: jest.fn().mockResolvedValue(ui),
        findScenarios: jest.fn(),
        killProcessTree: jest.fn(),
        runScenario: jest.fn(
            (file, opts, timeout, fixtures, message, attach) =>
                new Promise((resolve) => {
                    const child = { connected: true, send: jest.fn() };
                    attach(child);
                    jobs.push({ file, message, child, resolve });
                }),
        ),
    };
    return { ui, deps, jobs };
}

test('two sessions bind their own HTTP callbacks, status, frames and Memory', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const a = session(),
        b = session();
    const switchesA = { ...LEGACY_OPTIMIZATIONS, viewerSharedObjectRead: true };
    const switchesB = { ...LEGACY_OPTIMIZATIONS, viewerSingleSseSerialization: true };
    const closeA = await runViewerMode({ ...config, optimizations: switchesA }, a.deps);
    const closeB = await runViewerMode({ ...config, optimizations: switchesB }, b.deps);
    const [first, second] = [a, b].map((s) => s.deps.startServer.mock.calls[0][0]);
    expect(first.lastStart).not.toBe(second.lastStart);
    expect(first.optimizations).toEqual(switchesA);
    expect(second.optimizations).toEqual(switchesB);
    expect(a.deps.runScenario.mock.calls[0][1].optimizations).toEqual(switchesA);
    expect(b.deps.runScenario.mock.calls[0][1].optimizations).toEqual(switchesB);
    const job = a.jobs[0];
    expect(job.file).toBe(path.join(config.scenariosDir, 'smoke-empty.scenario.js'));
    job.message({ type: 'viewer:memory', tick: 0, bots: { bot: { type: 'keyframe', data: { a: 1 } } } });
    expect(first.memoryHistory.reconstruct(0, 'bot')).toEqual({ a: 1 });
    expect(second.memoryHistory.size()).toBe(0);
    const status = { type: 'viewer:status', tick: 5 };
    job.message(status);
    expect(a.ui.updateStatus).toHaveBeenCalledWith(status);
    expect(b.ui.updateStatus).not.toHaveBeenCalledWith(status);
    job.message({ type: 'viewer:frame' });
    expect(a.ui.broadcast).toHaveBeenCalledTimes(1);
    first.sendCommand({ action: 'pause' });
    expect(job.child.send).toHaveBeenCalledWith({ action: 'pause' });
    await closeA();
    expect(b.ui.close).not.toHaveBeenCalled();
    await closeB();
    for (const s of [a, b]) s.jobs[0].resolve({ status: 'skip' });
});

test('restart and Stop All drop pending jobs and suppress stale results', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const { ui, deps, jobs } = session();
    const optimizations = { ...LEGACY_OPTIMIZATIONS, batchRoomObservations: true };
    const close = await runViewerMode({ ...config, only: null, optimizations }, deps);
    const { onRunScenario, onStopAll } = deps.startServer.mock.calls[0][0];
    const run = () => onRunScenario('a.scenario.js', false);
    run();
    run();
    run();
    expect(jobs[0].child.send).toHaveBeenCalledTimes(1);
    jobs[0].resolve({ status: 'skip' });
    await Promise.resolve();
    expect(jobs).toHaveLength(2);
    onRunScenario('b.scenario.js', false);
    onStopAll();
    run();
    jobs[1].resolve({ status: 'skip' });
    await Promise.resolve();
    expect(jobs[2].file).toBe('a.scenario.js');
    jobs[1].message({ type: 'viewer:scenario-result', status: 'fail' });
    expect(ui.broadcastScenarioResult).not.toHaveBeenCalled();
    jobs[2].resolve({ status: 'pass' });
    await Promise.resolve();
    expect(ui.broadcastScenarioResult).toHaveBeenCalledTimes(1);
    expect(jobs).toHaveLength(3);
    expect(deps.runScenario.mock.calls.map(([, opts]) => opts.optimizations)).toEqual([
        optimizations,
        optimizations,
        optimizations,
    ]);
    await close();
});

test('closes the server when runner setup fails', async () => {
    const { ui, deps } = session();
    await expect(runViewerMode(config, { ...deps, runScenario: null })).rejects.toThrow('runScenario');
    expect(ui.close).toHaveBeenCalledTimes(1);
});
