'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkerMessageHandler } = require('../src/tools/viewer/workerMessages');
const { createMemoryHistory } = require('../src/tools/viewer/memoryHistory');

afterEach(() => jest.restoreAllMocks());

test('restore errors preserve paused state and worker stats omit the transport type', () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const uiServer = {
        broadcastError: jest.fn(),
        updateStatus: jest.fn(),
        broadcastRestored: jest.fn(),
        setWorkerStats: jest.fn(),
    };
    const route = createWorkerMessageHandler({ uiServer });
    route({ type: 'viewer:restore-error', error: 'invalid' });
    expect(uiServer.broadcastError).toHaveBeenCalledWith('restore', 'invalid');
    expect(uiServer.updateStatus).not.toHaveBeenCalled();
    route({ type: 'viewer:restored', tick: 9 });
    expect(uiServer.updateStatus).toHaveBeenCalledWith({ state: 'running', tick: 9 });
    expect(uiServer.broadcastRestored).toHaveBeenCalledWith(9);
    route({ type: 'viewer:worker-stats', pid: 18 });
    expect(uiServer.setWorkerStats).toHaveBeenCalledWith({ pid: 18 });
});

test('only returns available bot Memory to a connected child, including tick zero', () => {
    const route = createWorkerMessageHandler({ memoryHistory: createMemoryHistory() });
    const child = { connected: true, send: jest.fn() };
    route({ type: 'viewer:memory', tick: 0, bots: { a: { type: 'keyframe', data: { x: 1 } } } });
    const request = { type: 'viewer:memory-request', tick: 0, bots: ['a', 'b'] };
    route(request, child);
    expect(child.send).toHaveBeenCalledWith({ type: 'viewer:memory-reconstruct', tick: 0, memories: { a: { x: 1 } } });
    child.connected = false;
    route(request, child);
    expect(child.send).toHaveBeenCalledTimes(1);
});

test('acknowledges a persisted dump only after a successful write', () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const snapshotsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-snapshot-'));
    try {
        const child = { connected: true, send: jest.fn() };
        const dump = { meta: { scenario: 'dir/test.scenario.js', tick: 8 } };
        const msg = { type: 'viewer:snapshot-data', dump };
        createWorkerMessageHandler({ snapshotsDir })(msg, child);
        const [ack] = child.send.mock.calls[0];
        expect(ack.type).toBe('viewer:snapshot-saved');
        expect(path.basename(ack.path)).toMatch(/^snapshot-test-tick8-/);
        expect(JSON.parse(fs.readFileSync(ack.path, 'utf8'))).toEqual(dump);
        createWorkerMessageHandler({ snapshotsDir: ack.path })(msg, child);
        expect(error).toHaveBeenCalled();
        expect(child.send).toHaveBeenCalledTimes(1);
    } finally {
        fs.rmSync(snapshotsDir, { recursive: true, force: true });
    }
});
