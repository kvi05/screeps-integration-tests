'use strict';

const fs = require('fs');
const path = require('path');
const { FrameworkError } = require('../../lib/errors');
const { createUiServer } = require('./server');
const { createMemoryHistory } = require('./memoryHistory');
const { createScenarioRunner } = require('./scenarioRunner');
const { createWorkerMessageHandler } = require('./workerMessages');

/**
 * Start a Viewer session. The listening server keeps the CLI alive.
 * Startup errors propagate to the CLI. The caller can stop jobs and close HTTP.
 *
 * @param {import('../../lib/config/config').FrameworkConfig} config
 * @param {Object} deps
 * @param {import('./scenarioRunner').RunScenarioFn} deps.runScenario
 * @param {(dir:string, only:string|null) => string[]} deps.findScenarios
 * @param {(pid:number, signal:string, cb:Function) => void} deps.killProcessTree
 * @param {typeof createUiServer} [deps.startServer]
 * @returns {Promise<() => Promise<void>>}
 */
async function runViewerMode(config, { runScenario, findScenarios, killProcessTree, startServer = createUiServer }) {
    // Fail loud, fail early: the viewer UI is a prebuilt bundle. Without it
    // the HTTP server would start fine but the browser would only get 404s.
    const viewerDistIndex = path.join(__dirname, 'dist', 'index.html');
    if (!fs.existsSync(viewerDistIndex)) {
        throw new FrameworkError('VIEWER_NOT_BUILT', path.dirname(viewerDistIndex));
    }

    /** @type {{scenario:string, maxTicks:number, replayBuffer:number}} */
    const lastStart = { scenario: '', maxTicks: 0, replayBuffer: 0 };

    // Create Memory history ring buffer — capacity matches viewer replay buffer
    // so client-side and server-side ring buffers stay in sync.
    const replayBufferTicks = config.viewerOptions.replayBuffer;
    const memoryHistory = createMemoryHistory({
        maxTicks: replayBufferTicks,
    });

    // The scenario runner (src/tools/viewer/scenarioRunner.js) owns the
    // queue/worker-pool mechanics: the pending queue, the running-job
    // registry, concurrency limits, stop semantics and the IPC messages it
    // owns (`viewer:frame`, late `viewer:scenario-result` suppression).
    // It is created after the UI server (it needs the server for SSE
    // broadcasts) and referenced lazily from the server callbacks below, so
    // a request racing the setup is ignored instead of crashing.
    let runner = null;

    const uiServer = await startServer({
        port: config.viewerPort ?? undefined,
        scenariosDir: config.scenariosDir,
        snapshotsDir: config.snapshotsDir,
        optimizations: config.optimizations,
        lastStart,
        memoryHistory,
        sendCommand: (cmd) => {
            // Live-control commands (pause/resume/step/speed/snapshot/
            // dispose) target the single interactive job's worker.
            if (runner) runner.sendToInteractive(cmd);
        },
        onRunScenario: (scenarioPath, interactive) => {
            if (runner) runner.launchScenario(scenarioPath, interactive);
        },
        onRunFromSnapshot: (snapshotData) => {
            if (runner) runner.launchFromSnapshot(snapshotData);
        },
        onRunAll: () => {
            if (runner) runner.runAllScenarios();
        },
        onStopAll: () => {
            if (runner) runner.stopAll();
        },
    });

    try {
        runner = createScenarioRunner({
            runScenario,
            ui: uiServer,
            lastStart,
            findScenarios,
            killProcessTree,
            onIpcMessage: createWorkerMessageHandler({ uiServer, memoryHistory, snapshotsDir: config.snapshotsDir }),
            maxJobs: config.jobs || 4,
            timeout: config.timeout,
            profiling: config.profiling || false,
            snapshotsDir: config.snapshotsDir,
            viewerOptions: config.viewerOptions,
            optimizations: config.optimizations,
            roomFixturesDir: config.roomFixturesDir,
            scenariosDir: config.scenariosDir,
            replayBufferTicks,
        });

        const viewerUrl = `http://127.0.0.1:${uiServer.port}`;

        if (config.only) {
            const scenarioPath = path.join(config.scenariosDir, `${config.only}.scenario.js`);
            console.log(`[runner] Auto-launching: ${config.only}`);
            runner.launchScenario(scenarioPath, true);
            console.log(`[runner] Viewer mode — ${config.only} at ${viewerUrl}?viewer`);
        } else {
            console.log(`[runner] Viewer mode — Scenario Manager at ${viewerUrl}`);
        }

        console.log('[runner] Press Ctrl+C to stop.');
    } catch (error) {
        await uiServer.close();
        throw error;
    }
    return async () => {
        runner.stopAll();
        await uiServer.close();
    };
}

module.exports = { runViewerMode };
