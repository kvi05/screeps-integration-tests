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
 * Starts a loopback Viewer SSE server and the requested clients for one benchmark.
 *
 * @param {{frameworkRoot:string, warmup:number, ticks:number, cacheDir?:string, firstTick?:number, replayBuffer?:number, signal?:AbortSignal, connectTimeoutMs?:number, optimizations?:import('../../src/lib/types').Optimizations, clientCount?:number, measureSseFanout?:boolean}} options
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
    clientCount = 1,
    measureSseFanout = false,
} = {}) {
    if (!frameworkRoot) throw new TypeError('frameworkRoot is required');
    if (!Number.isInteger(warmup) || warmup < 0 || !Number.isInteger(ticks) || ticks < 1) {
        throw new TypeError('warmup must be a non-negative integer and ticks a positive integer');
    }
    if (!Number.isInteger(firstTick)) throw new TypeError('firstTick must be an integer');
    if (!Number.isInteger(clientCount) || clientCount < 0) {
        throw new TypeError('clientCount must be a non-negative integer');
    }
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
    const gameTicks = [];
    const clients = Array.from({ length: clientCount }, () => ({
        gameTicks: [],
        broadcastSamples: [],
        endToEndSamples: [],
        measuredFrameBytes: 0,
        request: null,
    }));
    const preparationSamples = [];
    const serializationCounts = [];
    let parentCpuStart;
    let parentCpu;
    let broadcastCpuUs = 0;
    let resolveFrames;
    const framesDone = new Promise((resolve) => (resolveFrames = resolve));
    let closed = false;
    let terrainSent = false;
    let setupAbortListener;
    let setupTimer;

    function checkFrameDelivery() {
        if (gameTicks.length < expected || clients.some((client) => client.gameTicks.length < expected)) return;
        if (parentCpuStart && !parentCpu) parentCpu = process.cpuUsage(parentCpuStart);
        resolveFrames();
    }

    function connect(client) {
        return new Promise((resolve, reject) => {
            let sseBuffer = '';
            client.request = http.get({ host: '127.0.0.1', port: ui.port, path: '/api/sse' }, (response) => {
                response.setEncoding('utf8');
                response.on('error', reject);
                response.on('data', (chunk) => {
                    sseBuffer += chunk;
                    let boundary;
                    while ((boundary = sseBuffer.indexOf('\n\n')) !== -1) {
                        const block = sseBuffer.slice(0, boundary);
                        sseBuffer = sseBuffer.slice(boundary + 2);
                        const type = /^event: (.+)$/m.exec(block)?.[1];
                        if (type === 'status') resolve();
                        if (type !== 'frame') continue;
                        let frame;
                        try {
                            frame = JSON.parse(/^data: (.+)$/m.exec(block)?.[1]);
                        } catch {
                            // Mark malformed events as missing ticks in validation.
                        }
                        const receiveNs = nowNs();
                        const tick = frame?.gameTime ?? null;
                        const sentNs = ipcNs.get(tick);
                        const broadcastAtNs = broadcastNs.get(tick);
                        if (sentNs !== undefined) client.endToEndSamples.push(nsToMs(receiveNs - sentNs));
                        if (broadcastAtNs !== undefined)
                            client.broadcastSamples.push(nsToMs(receiveNs - broadcastAtNs));
                        if (measureSseFanout && client.gameTicks.length >= 1 + warmup) {
                            client.measuredFrameBytes += Buffer.byteLength(block) + 2;
                        }
                        client.gameTicks.push(tick);
                        checkFrameDelivery();
                    }
                });
            });
            client.request.once('error', reject);
        });
    }

    try {
        await Promise.race([
            Promise.all(clients.map(connect)),
            new Promise((_, reject) => {
                setupTimer = setTimeout(
                    () => reject(new Error('Timed out connecting benchmark SSE clients')),
                    connectTimeoutMs,
                );
                setupAbortListener = () => reject(signal.reason || new Error('Viewer benchmark setup aborted'));
                if (signal?.aborted) setupAbortListener();
                else signal?.addEventListener('abort', setupAbortListener, { once: true });
            }),
        ]);
    } catch (error) {
        await close();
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
        const index = gameTicks.length;
        gameTicks.push(message.gameTime);
        if (sentNs !== undefined) {
            ipcNs.set(message.gameTime, BigInt(sentNs));
            ipcSamples.push(nsToMs(receivedNs - BigInt(sentNs)));
        }
        // Match scenarioRunner: terrain is sent once, followed by every frame.
        if (!terrainSent && frame.terrain && Object.keys(frame.terrain).length) {
            terrainSent = true;
            ui.broadcastTerrain(frame.terrain);
        }
        if (measureSseFanout) {
            serializationCounts.push(0);
            // Count actual serialization without adding fields to the SSE payload.
            Object.defineProperty(frame, 'toJSON', {
                value() {
                    serializationCounts[index]++;
                    return frame;
                },
            });
            if (index === 1 + warmup) parentCpuStart = process.cpuUsage();
        }
        const measuredBroadcast = measureSseFanout && index >= 1 + warmup;
        const cpuStart = measuredBroadcast ? process.threadCpuUsage() : undefined;
        const broadcastAtNs = nowNs();
        broadcastNs.set(message.gameTime, broadcastAtNs);
        ui.broadcast(frame);
        if (measureSseFanout) preparationSamples.push(nsToMs(nowNs() - broadcastAtNs));
        if (cpuStart) {
            const { user, system } = process.threadCpuUsage(cpuStart);
            broadcastCpuUs += user + system;
        }
        if (clients.length === 0) checkFrameDelivery();
    }

    function phaseSummary(samples) {
        return {
            first: summarizeSamples(samples.slice(0, 1)),
            warmup: summarizeSamples(samples.slice(1, 1 + warmup)),
            measured: summarizeSamples(samples.slice(1 + warmup, 1 + warmup + ticks)),
        };
    }

    function validateTicks(sequence) {
        return sequence.length === expected && sequence.every((tick, index) => tick === firstTick + index);
    }

    function validateTiming(samples) {
        return samples.length === expected && samples.every((sample) => sample > 0);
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
        const sequenceValid = validateTicks(gameTicks) && clients.every((client) => validateTicks(client.gameTicks));
        const timestampCoverageValid =
            validateTiming(ipcSamples) &&
            clients.every(
                (client) => validateTiming(client.broadcastSamples) && validateTiming(client.endToEndSamples),
            );
        const expectedSerializations =
            optimizations?.viewerSingleSseSerialization === true ? Math.min(1, clientCount) : clientCount;
        const serializationCountValid = serializationCounts.every((count) => count === expectedSerializations);
        const firstClient = clients[0];
        return {
            expectedFrames: expected,
            receivedFrames: firstClient?.gameTicks.length ?? 0,
            timestampedFrames: firstClient?.endToEndSamples.length ?? 0,
            complete: completed && sequenceValid && timestampCoverageValid && serializationCountValid,
            tickSequenceValid: sequenceValid,
            ipcReceiveMs: phaseSummary(ipcSamples),
            sseBroadcastToReceiveMs: phaseSummary(firstClient?.broadcastSamples ?? []),
            sendToSseParseMs: phaseSummary(firstClient?.endToEndSamples ?? []),
            ...(measureSseFanout && {
                fanout: {
                    clientCount,
                    workerFrames: gameTicks.length,
                    serializationCountValid,
                    measuredSerializations: serializationCounts
                        .slice(1 + warmup)
                        .reduce((sum, count) => sum + count, 0),
                    broadcastPreparationMs: phaseSummary(preparationSamples),
                    measuredBroadcastCpuUs: broadcastCpuUs,
                    measuredParentCpuUs: parentCpu ? parentCpu.user + parentCpu.system : null,
                    clients: clients.map((client) => ({
                        receivedFrames: client.gameTicks.length,
                        measuredFrameBytes: client.measuredFrameBytes,
                        sendToSseParseMs: phaseSummary(client.endToEndSamples),
                    })),
                },
            }),
        };
    }

    async function close() {
        if (closed) return;
        closed = true;
        for (const client of clients) client.request?.destroy();
        await ui.close();
    }

    return { port: ui.port, onWorkerMessage, finish, close };
}

module.exports = { createBenchmarkInterceptor, createViewerBenchmark };
