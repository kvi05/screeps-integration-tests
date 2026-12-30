'use strict';

const http = require('http');
const path = require('path');
const { createBenchmarkInterceptor, createViewerBenchmark } = require('../scripts/benchmark/viewer');

const frameworkRoot = path.resolve(__dirname, '..');

function getJson(port, requestPath) {
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: requestPath }, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => (body += chunk));
            response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
        }).on('error', reject);
    });
}

describe('Viewer benchmark adapter', () => {
    test('routes status and Memory IPC, validates all frame phases, and omits payloads from results', async () => {
        const viewer = await createViewerBenchmark({ frameworkRoot, warmup: 1, ticks: 2 });
        try {
            viewer.onWorkerMessage({ type: 'viewer:status', state: 'running', tick: 0 });
            viewer.onWorkerMessage({
                type: 'viewer:memory',
                tick: 0,
                bots: { demo: { type: 'keyframe', data: { privateValue: 'must-not-be-in-result' } } },
            });
            const memory = await getJson(viewer.port, '/api/memory?tick=0&bot=demo');
            expect(memory).toEqual({ status: 200, body: { privateValue: 'must-not-be-in-result' } });

            for (let tick = 0; tick < 4; tick++) {
                viewer.onWorkerMessage({
                    type: 'viewer:frame',
                    gameTime: tick,
                    terrain: {},
                    objects: [{ _id: `private-${tick}` }],
                    _benchmarkSentNs: process.hrtime.bigint().toString(),
                });
            }
            const result = await viewer.finish(2000);
            expect(result).toMatchObject({
                expectedFrames: 4,
                receivedFrames: 4,
                timestampedFrames: 4,
                complete: true,
                tickSequenceValid: true,
            });
            expect(result.ipcReceiveMs).toHaveProperty('first');
            expect(result.sseBroadcastToReceiveMs).toHaveProperty('warmup');
            expect(result.sendToSseParseMs).toHaveProperty('measured');
            expect(JSON.stringify(result)).not.toContain('private');
        } finally {
            await viewer.close();
        }
    });

    test('timestamps the actual interceptor frame and delivers its gameTime through SSE', async () => {
        const viewer = await createViewerBenchmark({ frameworkRoot, warmup: 0, ticks: 1 });
        const listeners = new Set(process.listeners('message'));
        const originalSend = process.send;
        const forward = jest.fn(viewer.onWorkerMessage);
        process.send = forward;
        try {
            const interceptor = createBenchmarkInterceptor({ frameworkRoot });
            const adapter = { db: { 'rooms.objects': { find: async () => [] } }, env: { set: async () => {} } };
            for (let tickNum = 0; tickNum < 2; tickNum++) {
                await interceptor.afterTick({ adapter, roomStatus: {}, report: {}, tickNum });
            }
            expect(process.send).toBe(forward);
            expect(forward).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'viewer:frame',
                    gameTime: 0,
                    _benchmarkSentNs: expect.any(String),
                }),
            );
            await expect(viewer.finish(2000)).resolves.toMatchObject({ expectedFrames: 2, complete: true });
        } finally {
            if (originalSend) process.send = originalSend;
            else delete process.send;
            for (const listener of process.listeners('message')) {
                if (!listeners.has(listener)) process.off('message', listener);
            }
            await viewer.close();
        }
    });

    test.each([
        [0, true, 0],
        [3, false, 6],
        [3, true, 2],
    ])('measures fanout to %i clients with shared serialization %s', async (clientCount, enabled, count) => {
        const viewer = await createViewerBenchmark({
            frameworkRoot,
            warmup: 1,
            ticks: 2,
            clientCount,
            measureSseFanout: true,
            optimizations: { viewerSingleSseSerialization: enabled },
        });
        try {
            const frames = Array.from({ length: 4 }, (_, gameTime) => ({
                type: 'viewer:frame',
                gameTime,
                console: ['комната'],
            }));
            for (const frame of frames) {
                viewer.onWorkerMessage({ ...frame, _benchmarkSentNs: process.hrtime.bigint().toString() });
            }
            const measuredFrameBytes = frames
                .slice(2)
                .reduce((sum, frame) => sum + Buffer.byteLength(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`), 0);
            const result = await viewer.finish(2000);
            expect(result).toMatchObject({
                expectedFrames: 4,
                complete: true,
                fanout: {
                    clientCount,
                    workerFrames: 4,
                    measuredSerializations: count,
                    broadcastPreparationMs: { measured: { count: 2 } },
                    measuredParentCpuUs: expect.any(Number),
                    clients: Array.from({ length: clientCount }, () => ({
                        receivedFrames: 4,
                        measuredFrameBytes,
                        sendToSseParseMs: { measured: { count: 2 } },
                    })),
                },
            });
        } finally {
            await viewer.close();
        }
    });

    test('returns an incomplete result on delivery timeout and supports pre-aborted setup', async () => {
        const viewer = await createViewerBenchmark({ frameworkRoot, warmup: 0, ticks: 1 });
        try {
            const result = await viewer.finish(10);
            expect(result.complete).toBe(false);
            expect(result.receivedFrames).toBe(0);
        } finally {
            await viewer.close();
        }

        const controller = new AbortController();
        controller.abort(new Error('cancelled'));
        await expect(
            createViewerBenchmark({ frameworkRoot, warmup: 0, ticks: 1, signal: controller.signal }),
        ).rejects.toThrow('cancelled');
    });
});
