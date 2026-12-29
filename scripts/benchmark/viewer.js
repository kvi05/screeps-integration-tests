'use strict';

const http = require('http');
const path = require('path');
const { summarizeSamples } = require('./stats');

const nowNs = () => process.hrtime.bigint();
const nsToMs = (value) => Number(value) / 1e6;

/**
 * Creates the actual Viewer interceptor inside the dedicated benchmark worker.
 * Frame messages are tagged with monotonic nanoseconds at the send boundary.
 *
 * @param {{frameworkRoot:string, optimizations?:import('../../src/lib/types').Optimizations}} options
 * @returns {import('../../src/lib/types').TickInterceptor}
 */
function createBenchmarkInterceptor({ frameworkRoot, optimizations } = {}) {
    if (!frameworkRoot) throw new TypeError('frameworkRoot is required');
    const liveControlPath = path.join(frameworkRoot, 'src/tools/viewer/liveControl.js');
    const { createViewerInterceptor } = require(liveControlPath);
    const interceptor = createViewerInterceptor({
        scenarioPath: 'benchmark',
        paused: false,
        speed: 1000000,
        optimizations,
    });
    const actualAfterTick = interceptor.afterTick;
    return {
        ...interceptor,
        async afterTick(ctx) {
            const originalSend = process.send;
            if (!originalSend) return actualAfterTick(ctx);
            process.send = (message, ...args) =>
                originalSend.call(
                    process,
                    message && message.type === 'viewer:frame'
                        ? { ...message, _benchmarkSentNs: nowNs().toString() }
                        : message,
                    ...args,
                );
            try {
                return await actualAfterTick(ctx);
            } finally {
                process.send = originalSend;
            }
        },
    };
}

/**
 * Starts a loopback Viewer SSE server and local client for one benchmark.
 *
 * @param {{frameworkRoot:string, warmup:number, ticks:number, cacheDir?:string, firstTick?:number, replayBuffer?:number, signal?:AbortSignal, connectTimeoutMs?:number, optimizations?:import('../../src/lib/types').Optimizations}} options
 */
async function createViewerBenchmark({
    frameworkRoot,
    warmup,
    ticks,
    cacheDir,
    firstTick = 0,
    replayBuffer = 3000,
    signal,
    connectTimeoutMs = 5000,
    optimizations,
} = {}) {
    if (!frameworkRoot) throw new TypeError('frameworkRoot is required');
    if (!Number.isInteger(warmup) || warmup < 0 || !Number.isInteger(ticks) || ticks < 1) {
        throw new TypeError('warmup must be a non-negative integer and ticks a positive integer');
    }
    if (!Number.isInteger(firstTick)) throw new TypeError('firstTick must be an integer');
    if (signal?.aborted) throw signal.reason || new Error('Viewer benchmark setup aborted');

    const { createUiServer } = require(path.join(frameworkRoot, 'src/tools/viewer/server.js'));
    const { createMemoryHistory } = require(path.join(frameworkRoot, 'src/tools/viewer/memoryHistory.js'));
    const { createWorkerMessageHandler } = require(path.join(frameworkRoot, 'src/tools/viewer/workerMessages.js'));
    const memoryHistory = createMemoryHistory({ maxTicks: replayBuffer });
    const ui = await createUiServer({ port: 0, snapshotsDir: cacheDir, memoryHistory, optimizations });
    const routeIpcMessage = createWorkerMessageHandler({ uiServer: ui, memoryHistory, snapshotsDir: cacheDir });
    const expected = 1 + warmup + ticks;
    const ipcNs = new Map();
    const broadcastNs = new Map();
    const ipcSamples = [];
    const broadcastSamples = [];
    const endToEndSamples = [];
    const gameTicks = [];
    const timestampedFrames = new Set();
    let sseBuffer = '';
    let resolveReady;
    const sseReady = new Promise((resolve) => (resolveReady = resolve));
    let resolveFrames;
    const framesDone = new Promise((resolve) => (resolveFrames = resolve));
    let closed = false;
    let terrainSent = false;
    let sseRequest;
    let setupAbortListener;
    let setupTimer;

    try {
        sseRequest = http.get({ host: '127.0.0.1', port: ui.port, path: '/api/sse' }, (response) => {
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
                sseBuffer += chunk;
                let boundary;
                while ((boundary = sseBuffer.indexOf('\n\n')) !== -1) {
                    const block = sseBuffer.slice(0, boundary);
                    sseBuffer = sseBuffer.slice(boundary + 2);
                    const type = /^event: (.+)$/m.exec(block)?.[1];
                    const data = /^data: (.+)$/m.exec(block)?.[1];
                    if (type === 'status') resolveReady();
                    if (type !== 'frame' || !data) continue;
                    try {
                        const frame = JSON.parse(data);
                        const receiveNs = nowNs();
                        const sentNs = ipcNs.get(frame.gameTime);
                        const broadcastAtNs = broadcastNs.get(frame.gameTime);
                        if (sentNs !== undefined) {
                            endToEndSamples.push(nsToMs(receiveNs - sentNs));
                            timestampedFrames.add(frame.gameTime);
                        }
                        if (broadcastAtNs !== undefined) {
                            broadcastSamples.push(nsToMs(receiveNs - broadcastAtNs));
                        }
                        gameTicks.push(frame.gameTime);
                    } catch {
                        gameTicks.push(null);
                    }
                    if (gameTicks.length >= expected) resolveFrames();
                }
            });
        });
        await Promise.race([
            sseReady,
            new Promise((_, reject) => {
                sseRequest.once('error', reject);
                setupTimer = setTimeout(
                    () => reject(new Error('Timed out connecting benchmark SSE client')),
                    connectTimeoutMs,
                );
                setupAbortListener = () => reject(signal.reason || new Error('Viewer benchmark setup aborted'));
                if (signal?.aborted) setupAbortListener();
                else signal?.addEventListener('abort', setupAbortListener, { once: true });
            }),
        ]);
    } catch (error) {
        sseRequest?.destroy();
        await ui.close();
        throw error;
    } finally {
        clearTimeout(setupTimer);
        if (setupAbortListener) signal?.removeEventListener('abort', setupAbortListener);
    }

    function onWorkerMessage(message) {
        if (!message || typeof message.type !== 'string') return;
        if (message.type !== 'viewer:frame') {
            // Route only state messages. Snapshot IPC is intentionally omitted
            // so benchmark runs never write private snapshots to disk.
            if (message.type === 'viewer:status' || message.type === 'viewer:memory') routeIpcMessage(message);
            return;
        }
        const receivedNs = nowNs();
        const sentNs = message._benchmarkSentNs;
        const { _benchmarkSentNs: _discardedBenchmarkTime, ...frame } = message;
        if (sentNs !== undefined) {
            ipcNs.set(message.gameTime, BigInt(sentNs));
            ipcSamples.push(nsToMs(receivedNs - BigInt(sentNs)));
        }
        // Match scenarioRunner: terrain is sent once, followed by every frame.
        if (!terrainSent && frame.terrain && Object.keys(frame.terrain).length) {
            terrainSent = true;
            ui.broadcastTerrain(frame.terrain);
        }
        broadcastNs.set(message.gameTime, nowNs());
        ui.broadcast(frame);
    }

    function phaseSummary(samples) {
        return {
            first: summarizeSamples(samples.slice(0, 1)),
            warmup: summarizeSamples(samples.slice(1, 1 + warmup)),
            measured: summarizeSamples(samples.slice(1 + warmup, 1 + warmup + ticks)),
        };
    }

    async function finish(timeoutMs = 30000, finishSignal) {
        const activeSignal = finishSignal || signal;
        let timeout;
        let abortListener;
        const completed = await Promise.race([
            framesDone.then(() => true),
            new Promise((resolve) => (timeout = setTimeout(() => resolve(false), timeoutMs))),
            new Promise((resolve) => {
                if (!activeSignal) return;
                abortListener = () => resolve(false);
                if (activeSignal.aborted) resolve(false);
                else activeSignal.addEventListener('abort', abortListener, { once: true });
            }),
        ]);
        clearTimeout(timeout);
        if (abortListener) activeSignal.removeEventListener('abort', abortListener);
        const validTicks = gameTicks.length === expected && gameTicks.every(Number.isFinite);
        const sequenceValid = validTicks && gameTicks.every((tick, index) => tick === firstTick + index);
        const timestampCoverageValid =
            timestampedFrames.size === expected &&
            [ipcSamples, broadcastSamples, endToEndSamples].every(
                (samples) => samples.length === expected && samples.every((sample) => sample > 0),
            );
        return {
            expectedFrames: expected,
            receivedFrames: gameTicks.length,
            timestampedFrames: timestampedFrames.size,
            complete: completed && sequenceValid && timestampCoverageValid,
            tickSequenceValid: sequenceValid,
            ipcReceiveMs: phaseSummary(ipcSamples),
            sseBroadcastToReceiveMs: phaseSummary(broadcastSamples),
            sendToSseParseMs: phaseSummary(endToEndSamples),
        };
    }

    async function close() {
        if (closed) return;
        closed = true;
        sseRequest?.destroy();
        await ui.close();
    }

    return { port: ui.port, onWorkerMessage, finish, close };
}

module.exports = { createBenchmarkInterceptor, createViewerBenchmark };
