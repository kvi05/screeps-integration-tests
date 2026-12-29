'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { launchWorker } = require('../scripts/benchmark/launcher');

describe('benchmark worker launcher', () => {
    let tempRoot;

    beforeEach(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-benchmark-launcher-'));
    });

    afterEach(() => {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('sends start options, forwards progress and waits for a successful exit', async () => {
        const workerPath = writeWorker(`
            process.on('message', message => {
                process.send({ type: 'benchmark:progress', result: { step: 1 } });
                process.send({ type: 'benchmark:result', result: { cwd: process.cwd(), options: message.options } }, () => {
                    process.disconnect();
                    process.exit(0);
                });
            });
        `);
        const messages = [];
        const result = await launchWorker({
            options: { ticks: 3 },
            runDir: tempRoot,
            timeoutMs: 2000,
            workerPath,
            onMessage: (message) => messages.push(message),
        });
        expect(result.status).toBe('ok');
        expect(result.result).toEqual({ cwd: tempRoot, options: { ticks: 3 } });
        expect(result.wallMs).toBeGreaterThanOrEqual(0);
        expect(messages).toEqual([{ type: 'benchmark:progress', result: { step: 1 } }]);
    });

    test('keeps a checkpoint and marks a result followed by a failing exit as error', async () => {
        const workerPath = writeWorker(`
            process.on('message', () => {
                process.send({ type: 'benchmark:checkpoint', checkpoint: { phase: 'measure', count: 2 } });
                process.send({ type: 'benchmark:result', result: { status: 'ok' } }, () => {
                    process.disconnect();
                    process.exit(7);
                });
            });
        `);
        const result = await launchWorker({ options: {}, runDir: tempRoot, timeoutMs: 2000, workerPath });
        expect(result).toMatchObject({
            status: 'error',
            error: 'worker_exit',
            checkpoint: { phase: 'measure', count: 2 },
        });
        expect(result.result).toBeUndefined();
    });

    test('kills a worker on timeout and returns only safe status fields', async () => {
        const workerPath = writeWorker(`process.on('message', () => setTimeout(() => {}, 10000));`);
        const result = await launchWorker({ options: {}, runDir: tempRoot, timeoutMs: 100, workerPath });
        expect(result.status).toBe('timeout');
        expect(result.checkpoint).toBeNull();
        expect(result.wallMs).toBeGreaterThanOrEqual(90);
        expect(result.pid).toBeUndefined();
    });

    test('kills a worker when its signal is aborted', async () => {
        const workerPath = writeWorker(`process.on('message', () => setTimeout(() => {}, 10000));`);
        const controller = new AbortController();
        const pending = launchWorker({
            options: {},
            runDir: tempRoot,
            timeoutMs: 2000,
            signal: controller.signal,
            workerPath,
        });
        setTimeout(() => controller.abort(), 50);
        const result = await pending;
        expect(result.status).toBe('interrupted');
        expect(result.wallMs).toBeGreaterThanOrEqual(40);
    });

    test('reports a premature clean exit as a protocol error', async () => {
        const workerPath = writeWorker(`process.on('message', () => process.exit(0));`);
        const result = await launchWorker({ options: {}, runDir: tempRoot, timeoutMs: 2000, workerPath });
        expect(result.status).toBe('error');
        expect(result.error).toBe('worker_protocol');
    });

    function writeWorker(source) {
        const workerPath = path.join(tempRoot, `worker-${Math.random().toString(16).slice(2)}.js`);
        fs.writeFileSync(workerPath, `'use strict';\n${source}\n`);
        return workerPath;
    }
});
