'use strict';

const { EventEmitter } = require('node:events');
const { createWorld, createWorldWithTimings } = require('../src/lib/orchestration/world');
const { prepareServer, addBots } = require('../src/lib/runtime/runtime');
const { collectMetrics, collectBotMetrics } = require('../src/lib/observers/metrics');
const { setTickInterceptor, clearTickInterceptor } = require('../src/lib/orchestration/tickHooks');
const { clearWorldReports } = require('../src/lib/orchestration/worldReports');
const { resolveRuntimeOptimizations } = require('../src/lib/config/optimizations');

jest.mock('../src/lib/runtime/runtime', () => ({ prepareServer: jest.fn(), addBots: jest.fn() }));
jest.mock('../src/lib/builders', () => ({ materializeRoom: jest.fn() }));
jest.mock('../src/lib/observers/metrics', () => ({
    ...jest.requireActual('../src/lib/observers/metrics'),
    collectMetrics: jest.fn(),
    collectBotMetrics: jest.fn(),
}));

const worlds = [];
afterEach(async () => {
    clearTickInterceptor();
    for (const world of worlds.splice(0)) await world.dispose();
    clearWorldReports();
    jest.clearAllMocks();
});

async function setup(options = {}, order = [], onTickTimings) {
    let objects = [{ _id: 'lost', user: 'id' }];
    const record = (name, value) => () => {
        order.push(name);
        return value;
    };
    const server = {
        start: jest.fn(),
        tick: jest.fn(async () => {
            order.push('server');
            objects = [];
        }),
    };
    const adapter = {
        db: {
            'rooms.objects': {
                find: () => {
                    order.push('owners');
                    return objects;
                },
                findOne: record('rcl', { level: 2 }),
            },
        },
        env: {
            keys: { MEMORY: 'mem', ROOM_EVENT_LOG: 'events' },
            hget: jest.fn(record('log', '[{"objectId":"lost"}]')),
            get: record('memory', '{"ok":true}'),
        },
        hashGetMany: jest.fn(async (_key, rooms) => rooms.map((name) => JSON.stringify([{ objectId: name }]))),
        readRoomObjects: jest.fn(),
    };
    const engineWatch = { dispose: jest.fn(), activate: (dispose) => dispose, race: jest.fn((p) => p) };
    prepareServer.mockImplementationOnce(async ({ optimizations }) => ({
        adapter,
        server,
        engineWatch,
        dispose: jest.fn(),
        optimizations: resolveRuntimeOptimizations(optimizations),
    }));
    const bot = Object.assign(new EventEmitter(), { id: 'id' });
    addBots.mockResolvedValueOnce({ bots: { a: bot }, resolvedBots: { a: {} } });
    collectMetrics.mockImplementation(record('room', { rcl: 2 }));
    collectBotMetrics.mockImplementation(record('bot', { cpu: 3 }));
    const worldOptions = {
        rooms: [{ name: 'R' }],
        bots: [{ username: 'a' }],
        metrics: { every: 3, rooms: true, bots: true },
        optimizations: { batchEventLogs: false, batchRoomObservations: false },
        ...options,
    };
    const world = await (onTickTimings
        ? createWorldWithTimings(worldOptions, onTickTimings)
        : createWorld(worldOptions));
    worlds.push(world);
    return { world, adapter, server, engineWatch };
}

test('run retains the tick failure when finalization cannot read storage', async () => {
    const { world, adapter, server } = await setup();
    const tickError = new Error('engine failed inside the tick');
    server.tick.mockRejectedValueOnce(tickError);
    adapter.db['rooms.objects'].findOne = async () => {
        throw new Error('session storage is closed');
    };

    await expect(world.run()).rejects.toBe(tickError);
});

test('one step from a saved tick preserves owners, hook arguments and observation order', async () => {
    const order = [];
    const beforeTick = jest.fn(({ tickNum, report }) => {
        order.push(['before', tickNum, report.ticksRun]);
    });
    const afterTick = jest.fn(({ tickNum, report }) => {
        order.push(['after', tickNum, report.ticksRun]);
    });
    const onTick = jest.fn(async (w, n) => {
        order.push(['callback', n, w.report.ticksRun]);
    });
    const handler = jest.fn(async () => {
        order.push('event');
    });
    const { world, server, adapter, engineWatch } = await setup(
        {
            tickInterceptor: { beforeTick, afterTick },
            events: [{ atTick: 6, action: 'inspect', room: 'R', params: { v: 1 } }],
            onTick,
            until: {
                predicate: async ({ report }) => {
                    order.push(['predicate', report.ticksRun]);
                    return true;
                },
            },
        },
        order,
    );
    world.report.ticksRun = 6;
    world.registerEvent('inspect', handler);
    await world.tick(4);
    expect(order).toEqual([
        ['before', 6, 6],
        'owners',
        'server',
        'log',
        'owners',
        'room',
        'rcl',
        'bot',
        'event',
        ['callback', 6, 7],
        ['after', 6, 7],
        'memory',
        ['predicate', 7],
        'memory',
        'rcl',
    ]);
    for (const hook of [beforeTick, afterTick])
        expect(hook).toHaveBeenCalledWith({
            tickNum: 6,
            report: world.report,
            adapter,
            server,
            bots: world.bots,
            roomStatus: world.rooms,
        });
    expect(handler).toHaveBeenCalledWith(adapter, 'R', { v: 1 });
    expect(onTick).toHaveBeenCalledWith(world, 6);
    expect(collectBotMetrics).toHaveBeenCalledWith(adapter, 'id');
    expect(engineWatch.race).toHaveBeenCalledTimes(1);
    expect(world.report.objectOwners.lost).toBe('id');
    expect(world.report.events).toEqual([{ tick: 6, objectId: 'lost' }]);
    expect(world.report.metrics.series('bots', 'a')[0].tick).toBe(6);
    await world.run();
    expect(server.tick).toHaveBeenCalledTimes(1);
});

test('reports monotonic phase durations for each completed step through both loops', async () => {
    const timings = jest.fn();
    const { world } = await setup({ ticks: 2, tickInterceptor: { afterTick: jest.fn() } }, [], timings);
    await world.tick();
    await world.run();

    expect(timings).toHaveBeenCalledTimes(2);
    for (const [sample] of timings.mock.calls) {
        expect(Object.keys(sample).sort()).toEqual(['afterTickMs', 'finalizeMs', 'observationsMs', 'serverMs']);
        expect(Object.values(sample).every((ms) => Number.isFinite(ms) && ms >= 0)).toBe(true);
    }
});

test('skipped or thrown steps emit no timing sample', async () => {
    const timings = jest.fn();
    const beforeTick = jest.fn().mockResolvedValueOnce(true);
    const { world, server } = await setup({ tickInterceptor: { beforeTick } }, [], timings);
    await world.tick();
    server.tick.mockRejectedValueOnce(new Error('engine crash'));
    await expect(world.tick()).rejects.toThrow('engine crash');
    expect(timings).not.toHaveBeenCalled();
});

test.each(['run', 'tick'])('%s stops before server advancement and prefers explicit hooks', async (method) => {
    const worker = jest.fn();
    setTickInterceptor({ beforeTick: worker });
    const beforeTick = jest.fn(async () => true);
    const { world, server } = await setup({ tickInterceptor: { beforeTick } });
    await world[method]();
    expect(worker).not.toHaveBeenCalled();
    expect(beforeTick).toHaveBeenCalledTimes(1);
    expect(server.tick).not.toHaveBeenCalled();
    expect(world.report.ticksRun).toBe(0);
    expect(collectMetrics).not.toHaveBeenCalled();
    expect(collectBotMetrics).not.toHaveBeenCalled();
});

test('manual and automatic steps share the clock and respect the hard limit', async () => {
    const getTickDelay = jest.fn(() => 0);
    setTickInterceptor({ getTickDelay });
    const { world, server } = await setup({ until: { maxTicks: 7 } });
    await world.tick(2);
    expect(getTickDelay).not.toHaveBeenCalled();
    await world.run();
    expect(getTickDelay).toHaveBeenCalledTimes(4);
    await world.tick(2);
    expect(world.report.ticksRun).toBe(7);
    expect(server.tick).toHaveBeenCalledTimes(7);
    expect(world.report.events).toHaveLength(7);
    for (const [kind, id] of [
        ['rooms', 'R'],
        ['bots', 'a'],
    ]) {
        expect(world.report.metrics.series(kind, id).map((s) => s.tick)).toEqual([0, 3, 6]);
    }
});

test.each([false, true])('event reporting preserves room order with batchEventLogs=%s', async (batchEventLogs) => {
    const names = Array.from({ length: 25 }, (_, i) => `W0N${25 - i}`);
    const { world, adapter } = await setup({
        rooms: names.map((name) => ({ name })),
        metrics: false,
        optimizations: { batchEventLogs, batchRoomObservations: false },
    });
    const log = (name) => (name === names[1] ? '{damaged' : JSON.stringify([{ objectId: name }]));
    adapter.env.hget.mockImplementation(async (_key, name) => log(name));
    adapter.hashGetMany.mockImplementation(async (_key, rooms) => rooms.map(log));
    await world.tick();
    expect(adapter.hashGetMany.mock.calls).toEqual(batchEventLogs ? [['events', names]] : []);
    expect(adapter.env.hget.mock.calls).toEqual(batchEventLogs ? [] : names.map((name) => ['events', name]));
    expect(adapter.readRoomObjects).not.toHaveBeenCalled();
    expect(world.report.events).toEqual(
        names.filter((name) => name !== names[1]).map((objectId) => ({ tick: 0, objectId })),
    );
    for (const name of names) {
        expect(world.rooms[name]).toMatchObject({ ticks: 1, events: Number(name !== names[1]) });
    }
    expect(world.report.frameworkWarnings).toEqual([]);
    await expect(world.getEventLog(names[0])).resolves.toEqual([{ objectId: names[0] }]);
    expect(adapter.env.hget).toHaveBeenLastCalledWith('events', names[0]);
});

test.each([false, true])('shared observations preserve tick phases with batchEventLogs=%s', async (batchEventLogs) => {
    const order = [];
    let level = 2;
    const onTick = jest.fn(async (world) => {
        order.push('callback');
        expect(world.report.finalRcl).toEqual({ R: level, S: 0 });
        level++;
    });
    const { world, adapter } = await setup(
        {
            rooms: [{ name: 'R' }, { name: 'S' }],
            metrics: { every: 3, rooms: true },
            optimizations: { batchRoomObservations: true, batchEventLogs },
            onTick,
        },
        order,
    );
    const log = JSON.stringify([{ objectId: 'lost' }, { objectId: 'new' }]);
    const readLog = (name) => (name === 'R' ? log : '[]');
    adapter.hashGetMany.mockImplementation(async (_key, rooms) => {
        order.push('logs');
        return rooms.map(readLog);
    });
    adapter.env.hget.mockImplementation(async (_key, name) => {
        order.push('log');
        return readLog(name);
    });
    adapter.readRoomObjects.mockImplementation(async () => {
        order.push('shared');
        return new Map([
            [
                'R',
                [
                    { _id: 'new', user: 'other', type: 'creep' },
                    { type: 'controller', level },
                ],
            ],
            ['S', []],
        ]);
    });
    adapter.db['rooms.objects'].findOne = ({ room }) => {
        order.push('rcl');
        return room === 'R' ? { level } : null;
    };

    await world.tick(4);
    expect(order).toEqual(
        Array(4)
            .fill([
                'owners',
                'owners',
                'server',
                ...(batchEventLogs ? ['logs'] : ['log', 'log']),
                'shared',
                'callback',
                'memory',
                'rcl',
                'rcl',
            ])
            .flat(),
    );
    expect(adapter.readRoomObjects.mock.calls).toEqual(
        [true, false, false, true].map((sample) => [['R', 'S'], sample]),
    );
    expect(collectMetrics).not.toHaveBeenCalled();
    expect(world.report.objectOwners).toEqual({ lost: 'id', new: 'other' });
    expect(world.report.events).toEqual(
        [0, 1, 2, 3].flatMap((tick) => ['lost', 'new'].map((objectId) => ({ tick, objectId }))),
    );
    expect(world.report.metrics.series('rooms', 'R')).toEqual([
        expect.objectContaining({ tick: 0, rcl: 2, creepCount: 1 }),
        expect.objectContaining({ tick: 3, rcl: 5, creepCount: 1 }),
    ]);
    expect(world.report.metrics.series('rooms', 'S')).toEqual([
        expect.objectContaining({ tick: 0, rcl: 0, creepCount: 0 }),
        expect.objectContaining({ tick: 3, rcl: 0, creepCount: 0 }),
    ]);
    expect(world.report.finalRcl).toEqual({ R: 6, S: 0 });
    expect(world.report.frameworkWarnings).toEqual([]);
});

test.each(['run', 'tick'])('%s rejects when the shared room read fails after collecting event logs', async (method) => {
    const onTick = jest.fn();
    const { world, adapter } = await setup({
        rooms: [{ name: 'R' }, { name: 'S' }],
        metrics: false,
        optimizations: { batchRoomObservations: true, batchEventLogs: false },
        onTick,
    });
    const failure = new Error('shared read failed');
    adapter.readRoomObjects.mockRejectedValueOnce(failure);
    await expect(world[method]()).rejects.toBe(failure);
    expect(adapter.env.hget.mock.calls).toEqual([
        ['events', 'R'],
        ['events', 'S'],
    ]);
    expect(adapter.readRoomObjects).toHaveBeenCalledWith(['R', 'S'], false);
    expect(onTick).not.toHaveBeenCalled();
});

test('a failed batch retries each room once and the next tick uses the batch again', async () => {
    const { world, adapter } = await setup({
        rooms: [{ name: 'R' }, { name: 'S' }],
        optimizations: { batchEventLogs: true, batchRoomObservations: false },
    });
    adapter.hashGetMany.mockRejectedValueOnce(new Error('batch unavailable'));
    adapter.env.hget.mockRejectedValueOnce(new Error('room unavailable'));
    await world.tick(2);
    expect(adapter.hashGetMany.mock.calls).toEqual(Array(2).fill(['events', ['R', 'S']]));
    expect(adapter.env.hget.mock.calls).toEqual([
        ['events', 'R'],
        ['events', 'S'],
    ]);
    expect(world.report.frameworkWarnings).toEqual([
        'eventLogs tick 0: batch unavailable',
        'eventLog room R: room unavailable',
    ]);
    expect(world.report.events).toEqual([
        { tick: 0, objectId: 'lost' },
        { tick: 1, objectId: 'R' },
        { tick: 1, objectId: 'S' },
    ]);
    expect(world.rooms.R).toMatchObject({ ticks: 2, events: 1 });
    expect(world.rooms.S).toMatchObject({ ticks: 2, events: 2 });
});

test('run finalizes before rethrowing onTick errors', async () => {
    const failure = new Error('callback');
    const { world, engineWatch } = await setup({
        onTick: async () => {
            throw failure;
        },
    });
    await expect(world.run()).rejects.toBe(failure);
    expect(engineWatch.race).toHaveBeenCalledTimes(2);
    expect(world.report.finalMemory.a).toEqual({ ok: true });
    expect(world.report.ticksRun).toBe(1);
});
