'use strict';

// Development-only preload for the engine-rpc benchmark. The benchmark worker
// enables it in child environments and brackets measured ticks over IPC.
function processRole(argv = process.argv) {
    const entry = String(argv[1] || '')
        .replaceAll('\\', '/')
        .toLowerCase();
    if (entry.endsWith('/runner.js')) return 'runner';
    if (entry.endsWith('/processor.js')) return 'processor';
    if (/\/storage\/(?:bin\/start|start)\.js$/.test(entry)) return 'storage';
    return null;
}

function installProbe({ role, rpcModule, processRef = process, ipc = true }) {
    if (!role || !rpcModule?.JSONFrameStream) return () => {};
    let active = false;
    let startCpu;
    let frames = {};
    const mapDirection = (message) => {
        const request = Object.hasOwn(message || {}, 'method');
        return request ? 'clientsToStorage' : 'storageToClients';
    };
    const makeFrame = rpcModule.JSONFrameStream.makeFrame;
    rpcModule.JSONFrameStream.makeFrame = function (message, codec, ...args) {
        const frame = makeFrame.call(this, message, codec, ...args);
        if (active) {
            const direction = mapDirection(message);
            const codecName = codec === 'v8' ? 'v8' : 'json';
            const record = (frames[direction] ||= { frames: 0, bytes: 0, byCodec: { json: 0, v8: 0 } });
            const bytes = Buffer.byteLength(frame);
            record.frames++;
            record.bytes += bytes;
            record.byCodec[codecName] += bytes;
        }
        return frame;
    };

    const send = (message) => {
        if (processRef.connected) processRef.send(message, () => {});
    };
    const start = () => {
        active = true;
        frames = {};
        startCpu = processRef.cpuUsage();
    };
    const stop = () => {
        active = false;
        const delta = processRef.cpuUsage(startCpu);
        return { role, pid: processRef.pid, cpuMicros: delta.user + delta.system, frames };
    };
    const onMessage = (message) => {
        if (!message || message.type !== 'benchmark:engine-rpc') return;
        if (message.command === 'start') {
            start();
            send({ type: 'benchmark:engine-rpc-ready', commandId: message.commandId, role, pid: processRef.pid });
        } else if (message.command === 'stop' && active) {
            send({
                type: 'benchmark:engine-rpc-sample',
                commandId: message.commandId,
                ...stop(),
            });
        }
    };
    if (ipc) {
        processRef.on('message', onMessage);
        send({ type: 'benchmark:engine-rpc-ready', commandId: 0, role, pid: processRef.pid });
    }
    return { start, stop, dispose: () => processRef.removeListener('message', onMessage) };
}

const role = processRole();
if (role) {
    // Keep the pinned driver's accessible-room cache race from invalidating
    // paired four-bot workloads; the setting is symmetric across both codecs.
    if (role === 'runner') process.env.RUNNER_THREADS = '1';
    const { createRequire } = require('node:module');
    try {
        const load = createRequire(process.argv[1]);
        installProbe({ role, rpcModule: load('@screeps/common/lib/rpc') });
    } catch {
        // A role without the RPC dependency is still discoverable for CPU data.
        const send = (message) => {
            if (process.connected) process.send(message, () => {});
        };
        let startCpu;
        send({ type: 'benchmark:engine-rpc-ready', commandId: 0, role, pid: process.pid });
        process.on('message', (message) => {
            if (message?.type === 'benchmark:engine-rpc' && message.command === 'start') {
                startCpu = process.cpuUsage();
                send({ type: 'benchmark:engine-rpc-ready', commandId: message.commandId, role, pid: process.pid });
            } else if (message?.type === 'benchmark:engine-rpc' && message.command === 'stop' && startCpu) {
                const delta = process.cpuUsage(startCpu);
                startCpu = undefined;
                send({
                    type: 'benchmark:engine-rpc-sample',
                    commandId: message.commandId,
                    role,
                    pid: process.pid,
                    cpuMicros: delta.user + delta.system,
                    frames: {},
                });
            }
        });
    }
}

module.exports = { installProbe, processRole };
