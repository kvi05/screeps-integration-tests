'use strict';

const net = require('node:net');
const { once } = require('node:events');
const { prepareEngineInstallation } = require('../src/lib/runtime/engineInstallation');

let rpc;

beforeAll(() => {
    prepareEngineInstallation();
    rpc = require('@screeps/common/lib/rpc');
});

function listenServer(codec, methods = {}) {
    const subscriptions = new Set();
    let pending;
    const serverMethods = {
        echo(value, callback) {
            callback(null, value);
        },
        fail(error, callback) {
            callback(error);
        },
        hold(value, callback) {
            pending = { value, callback };
        },
        subscribe(channel, callback) {
            const subscription = { channel, callback };
            subscriptions.add(subscription);
            return () => subscriptions.delete(subscription);
        },
        ...methods,
    };

    const server = net.createServer((socket) => new rpc.RpcServer(socket, serverMethods, codec));
    server.listen(0, '127.0.0.1');
    return {
        server,
        methods: serverMethods,
        subscriptions,
        get pending() {
            return pending;
        },
        async connect(role = 'client') {
            if (!server.listening) await once(server, 'listening');
            const socket = net.createConnection(server.address().port, '127.0.0.1');
            await once(socket, 'connect');
            return { socket, client: new rpc.RpcClient(socket, role) };
        },
        async close() {
            if (server.listening) {
                server.close();
                await once(server, 'close');
            }
        },
    };
}

function listenRpcPeer(port, codec) {
    const connections = [];
    const subscriptions = [];
    const published = [];
    const server = net.createServer((socket) => {
        const peer = {
            socket,
            channels: new Map(),
        };
        connections.push(peer);
        const methods = {
            subscribe(channel, callback) {
                peer.channels.set(channel, callback);
                subscriptions.push({ peer, channel });
                return () => peer.channels.delete(channel);
            },
            publish(channel, data, callback) {
                published.push({ peer, channel, data });
                callback(null, 'published');
            },
        };
        peer.rpc = new rpc.RpcServer(socket, methods, codec);
    });
    server.listen(port, '127.0.0.1');
    return {
        server,
        connections,
        subscriptions,
        published,
        async close() {
            for (const { socket } of connections) socket.destroy();
            if (server.listening) {
                const closed = once(server, 'close');
                server.close();
                await closed;
            }
        },
    };
}

function jsonRoundTrip(value) {
    return JSON.parse(JSON.stringify(value));
}

async function closeClient(client, socket) {
    if (!socket.destroyed) socket.destroy();
    await new Promise((resolve) => {
        if (socket.destroyed && socket.closed) resolve();
        else socket.once('close', resolve);
    });
    client?.socket.destroy();
}

test('JSONFrameStream parses partial headers/bodies and multiple coalesced frames', () => {
    const received = [];
    const stream = new rpc.JSONFrameStream((value) => received.push(value));
    const frames = Array.from({ length: 20 }, (_, id) => rpc.JSONFrameStream.makeFrame({ id, text: `frame-${id}` }));
    const combined = Buffer.concat(frames);

    // Split inside the 4-byte length, inside the payload, and between frames.
    stream.write(combined.subarray(0, 1));
    stream.write(combined.subarray(1, 3));
    stream.write(combined.subarray(3, 9));
    stream.write(combined.subarray(9));

    expect(received).toEqual(Array.from({ length: 20 }, (_, id) => ({ id, text: `frame-${id}` })));
});

test('makeFrame defaults to legacy JSON and JSONFrameStream exposes its selected codec', () => {
    const value = { list: [1, null], nested: { ok: true } };
    const frame = rpc.JSONFrameStream.makeFrame(value);
    const payload = frame.subarray(4);
    expect(frame.readUInt32BE(0)).toBe(payload.length);
    expect(JSON.parse(payload.toString('utf8'))).toEqual(value);

    const legacy = new rpc.JSONFrameStream(() => {});
    expect(legacy.codec).toBe('json');
});

test.each(['json', 'v8'])('%s codec round-trips normal RPC values with JSON semantics', async (codec) => {
    const server = listenServer(codec);
    const { client, socket } = await server.connect();
    try {
        await client.negotiate(codec);
        const input = {
            absent: undefined,
            explicitNull: null,
            finite: 12.5,
            notFinite: Infinity,
            buffer: Buffer.from([0, 1, 255]),
            nested: { omitted: undefined, kept: 'yes' },
            array: [undefined, null, NaN, -Infinity],
        };
        await expect(client.request('echo', input)).resolves.toEqual(jsonRoundTrip(input));
        await expect(client.request('echo', [undefined, null, 2])).resolves.toEqual([null, null, 2]);

        const errorValue = { code: 'BOT_REJECTED', message: 'expected test error' };
        await expect(client.request('fail', errorValue)).rejects.toEqual(errorValue);

        const notification = { channel: 'test-events', data: { payload: jsonRoundTrip(input) } };
        const received = new Promise((resolve) => client.subscribe('test-events', (...args) => resolve(args)));
        await waitFor(() => [...server.subscriptions].some(({ channel }) => channel === 'test-events'));
        for (const subscription of server.subscriptions) {
            if (subscription.channel === 'test-events') subscription.callback(notification);
        }
        await expect(received).resolves.toEqual([notification.data]);
    } finally {
        await closeClient(client, socket);
        await server.close();
    }
});

test('a bare legacy client and server continue to exchange JSON without negotiation', async () => {
    const server = listenServer('json');
    const { client, socket } = await server.connect();
    try {
        await expect(client.request('echo', { legacy: true, omitted: undefined })).resolves.toEqual({ legacy: true });
    } finally {
        await closeClient(client, socket);
        await server.close();
    }
});

test.each([
    ['json', 'v8'],
    ['v8', 'json'],
])('rejects codec mismatch when server uses %s and client requests %s', async (serverCodec, requestedCodec) => {
    const server = listenServer(serverCodec);
    const { client, socket } = await server.connect('runner');
    try {
        await expect(client.negotiate(requestedCodec)).rejects.toMatchObject({
            code: 'SIT_STORAGE_RPC_CODEC',
            message: expect.stringContaining('runner'),
        });
    } finally {
        await closeClient(client, socket);
        await server.close();
    }
});

test('socket close rejects pending and subsequent requests; a new connection negotiates cleanly', async () => {
    const server = listenServer('v8');
    const first = await server.connect();
    try {
        await first.client.negotiate('v8');
        const pending = first.client.request('hold', 'pending');
        await waitFor(() => server.pending?.value === 'pending');
        first.socket.destroy();
        await expect(pending).rejects.toThrow(/closed|socket|connection/i);
        await expect(first.client.request('echo', 'after-close')).rejects.toThrow(/closed|socket|connection/i);

        const second = await server.connect();
        try {
            await expect(second.client.negotiate('v8')).resolves.toBeUndefined();
            await expect(second.client.request('echo', 'fresh')).resolves.toBe('fresh');
        } finally {
            await closeClient(second.client, second.socket);
        }
    } finally {
        await closeClient(first.client, first.socket);
        await server.close();
    }
});

test('vendor storage reconnects with V8 and replays one application pub/sub subscription', async () => {
    const storage = require('@screeps/common/lib/storage');
    const firstPeer = listenRpcPeer(0, 'v8');
    let secondPeer;
    let port;
    try {
        await once(firstPeer.server, 'listening');
        port = firstPeer.server.address().port;
        await storage._connect({ port, host: '127.0.0.1', role: 'runner', rpcV8: '1' });

        const received = [];
        storage.pubsub.subscribe('app:events', (data) => received.push(data));
        await waitFor(() => firstPeer.subscriptions.filter(({ channel }) => channel === 'app:events').length === 1);

        await firstPeer.close();
        secondPeer = listenRpcPeer(port, 'v8');
        await once(secondPeer.server, 'listening');

        await waitFor(() => secondPeer.connections.length === 1, 4000);
        await waitFor(
            () => secondPeer.subscriptions.filter(({ channel }) => channel === 'app:events').length === 1,
            4000,
        );
        await expect(storage.pubsub.publish('app:probe', { afterReconnect: true })).resolves.toBe('published');
        expect(secondPeer.published).toEqual([
            { peer: secondPeer.connections[0], channel: 'app:probe', data: { afterReconnect: true } },
        ]);

        const callback = secondPeer.connections[0].channels.get('app:events');
        callback({ channel: 'app:events', data: { replayed: true } });
        await waitFor(() => received.length === 1);
        expect(received).toEqual([{ replayed: true }]);
    } finally {
        storage._disconnect(port);
        await firstPeer.close();
        await secondPeer?.close();
    }
});

async function waitFor(predicate, timeoutMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('Timed out waiting for RPC test condition');
}
