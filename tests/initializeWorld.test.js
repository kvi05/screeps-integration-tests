'use strict';

const { EventEmitter } = require('node:events');
const { createWorld } = require('../src/lib/orchestration/world');
const { initializeWorld } = require('../src/lib/orchestration/initializeWorld');
const {
    collectWorldCount,
    collectTotalWorldTicks,
    clearWorldReports,
} = require('../src/lib/orchestration/worldReports');
const { prepareServer, addBots } = require('../src/lib/runtime/runtime');
const { materializeRoom } = require('../src/lib/builders');
const { restoreState } = require('../src/lib/orchestration/restoreState');
const { setBotMemory } = require('../src/lib/builders/memory');

jest.mock('../src/lib/runtime/runtime', () => ({ prepareServer: jest.fn(), addBots: jest.fn() }));
jest.mock('../src/lib/builders', () => ({ materializeRoom: jest.fn() }));
jest.mock('../src/lib/builders/memory', () => ({
    ...jest.requireActual('../src/lib/builders/memory'),
    setBotMemory: jest.fn(),
}));
jest.mock('../src/lib/orchestration/restoreState', () => ({ restoreState: jest.fn() }));

function setup() {
    const order = [];
    const dispose = jest.fn(async () => {
        order.push('server');
    });
    const wrapped = jest.fn(async () => {
        order.push('wrapped');
        await dispose();
    });
    const engineWatch = { dispose: jest.fn(() => order.push('watch')), activate: jest.fn(() => wrapped) };
    const server = { start: jest.fn() };
    const adapter = {};
    const bot = Object.assign(new EventEmitter(), { id: 'fresh' });
    prepareServer.mockResolvedValueOnce({ server, adapter, dispose, engineWatch });
    addBots.mockResolvedValueOnce({ bots: { a: bot }, resolvedBots: { a: {} } });
    const snapshot = {
        meta: { rooms: ['W1N1'], bots: ['a'], botConfig: { a: { id: 'old', opts: { rooms: ['W1N1'] } } } },
        db: { 'rooms.objects': [] },
        env: { gameTime: 11 },
    };
    return { options: { snapshot, memory: { a: { x: 1 } } }, server, adapter, bot, engineWatch, dispose, order };
}

afterEach(() => {
    clearWorldReports();
    jest.restoreAllMocks();
    jest.resetAllMocks();
});

test.each(['addBots', 'materialize', 'start', 'activate', 'memory', 'restore'])(
    'rolls back %s failure exactly once',
    async (phase) => {
        const f = setup();
        const failure = new Error(phase);
        const fail = {
            addBots,
            materialize: materializeRoom,
            start: f.server.start,
            activate: f.engineWatch.activate,
            memory: setBotMemory,
            restore: restoreState,
        }[phase];
        if (phase === 'addBots') fail.mockReset().mockRejectedValueOnce(failure);
        else
            fail.mockImplementationOnce(() => {
                throw failure;
            });
        await expect(createWorld(f.options)).rejects.toBe(failure);
        expect(f.order).toEqual(['memory', 'restore'].includes(phase) ? ['wrapped', 'server'] : ['watch', 'server']);
        expect(f.dispose).toHaveBeenCalledTimes(1);
        expect(f.bot.listenerCount('console')).toBe(0);
        expect(collectWorldCount()).toBe(0);
        expect(collectTotalWorldTicks()).toBe(0);
    },
);

test('a rejected cleanup cannot replace the original asynchronous failure', async () => {
    const f = setup();
    const error = new Error('bots');
    addBots.mockReset().mockRejectedValueOnce(error);
    f.dispose.mockRejectedValueOnce(new Error('cleanup'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(createWorld(f.options)).rejects.toBe(error);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(f.dispose).toHaveBeenCalledTimes(1);
    expect(collectWorldCount()).toBe(0);
});

test('releases evaluation helpers before the runtime if binding fails', async () => {
    const f = setup();
    await expect(
        initializeWorld(f.options, ({ helpers }) => {
            helpers.disposeEvalInBot = () => f.order.push('helpers');
            throw new Error('bind');
        }),
    ).rejects.toThrow('bind');
    expect(f.order).toEqual(['helpers', 'wrapped', 'server']);
});

test('only completed worlds contribute, even with simultaneous starts and a later restore failure', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(10);
    const a = setup(),
        b = setup();
    restoreState.mockImplementation(async (adapter, bots, snapshot, { report, userIdMap }) => {
        expect(userIdMap).toEqual({ old: 'fresh' });
        report.ticksRun = snapshot.env.gameTime;
    });
    const [one, two] = await Promise.all([createWorld(a.options), createWorld(b.options)]);
    expect(prepareServer.mock.calls[0][0].cacheDir).not.toBe(prepareServer.mock.calls[1][0].cacheDir);
    expect(a.engineWatch.activate).toHaveBeenCalledWith(a.dispose);
    expect(a.dispose).not.toHaveBeenCalled();
    expect(one.bots.a).toBe(a.bot);
    expect(one.report.ticksRun).toBe(11);
    expect(two.report.metrics).not.toBe(one.report.metrics);
    const bad = setup();
    restoreState.mockRejectedValueOnce(new Error('restore'));
    await expect(createWorld(bad.options)).rejects.toThrow('restore');
    expect(collectWorldCount()).toBe(2);
    await one.dispose();
    one.report.ticksRun = 100;
    expect(collectTotalWorldTicks()).toBe(22);
    expect(b.dispose).not.toHaveBeenCalled();
    await two.dispose();
    for (const f of [a, b, bad]) expect(f.order).toEqual(['wrapped', 'server']);
});
