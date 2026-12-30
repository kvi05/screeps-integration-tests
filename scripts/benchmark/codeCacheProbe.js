'use strict';

// Preloaded by paired benchmark workers. Only the engine runner uses the probe.
const path = require('node:path');

if (process.env.DRIVER_MODULE === '@screeps/driver' && path.basename(process.argv[1] ?? '') === 'runner.js') {
    installProbe();
}

function installProbe() {
    // The pinned driver's accessible-room lookup can return undefined to a
    // second bot on the cold tick while the first bot's lookup is in flight.
    // Run bots sequentially in both variants, with separate server processes.
    process.env.RUNNER_THREADS = '1';

    const fs = require('node:fs');
    const { createRequire } = require('node:module');
    const { performance } = require('node:perf_hooks');
    const runnerRequire = createRequire(process.argv[1]);
    const driverEntry = runnerRequire.resolve('@screeps/driver');
    runnerRequire(driverEntry);
    const driverRequire = createRequire(driverEntry);
    const commonRequire = createRequire(driverRequire.resolve('@screeps/common'));
    const { JSONFrameStream, RpcClient } = commonRequire('./lib/rpc');
    const data = driverRequire('./runtime/data');
    const output = 'code-cache-probe.jsonl';
    const samples = new Map();
    const pending = new WeakMap();
    let responseBytes;

    // Measure the actual JSON response frame, including its four-byte header.
    // The pinned parser invokes the RPC callback synchronously on frame completion.
    const parse = JSONFrameStream.prototype._parse;
    JSONFrameStream.prototype._parse = function (buffer) {
        const previous = responseBytes;
        const frame = this.frame;
        if (frame?.size && buffer.length >= frame.size - frame.pointer) {
            responseBytes = frame.size + 4;
        }
        try {
            return parse.call(this, buffer);
        } finally {
            responseBytes = previous;
        }
    };

    const request = RpcClient.prototype.request;
    RpcClient.prototype.request = function (method, ...args) {
        const result = request.call(this, method, ...args);
        if (method === 'dbRequest' && args[0] === 'users.code' && args[1] === 'findOne') {
            const user = args[2][0].$and?.find((clause) => Object.hasOwn(clause, 'user'))?.user;
            const sample = samples.get(user);
            if (sample) {
                if (!pending.has(this)) pending.set(this, new Map());
                pending.get(this).set(this.requestId, { sample, start: performance.now() });
                sample.codeReads++;
            }
        }
        return result;
    };

    const processFrame = RpcClient.prototype._processFrame;
    RpcClient.prototype._processFrame = function (frame) {
        const requests = pending.get(this);
        const read = requests?.get(frame.id);
        if (read) {
            requests.delete(frame.id);
            read.sample.codeResponseBytes += responseBytes ?? 0;
            read.sample.codeReadMs += performance.now() - read.start;
        }
        return processFrame.call(this, frame);
    };

    const get = data.get;
    data.get = async function (userId) {
        const sample = { codeReads: 0, codeResponseBytes: 0, codeReadMs: 0 };
        samples.set(userId, sample);
        const start = performance.now();
        try {
            const result = await get(userId);
            const runtimeDataMs = performance.now() - start;
            fs.appendFileSync(output, JSON.stringify({ gameTime: result.time, runtimeDataMs, ...sample }) + '\n');
            return result;
        } finally {
            samples.delete(userId);
        }
    };
}
