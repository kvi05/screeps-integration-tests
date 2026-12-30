'use strict';

const { prepareEngineInstallation } = require('../src/lib/runtime/engineInstallation');

function collection(findResult = []) {
    return {
        find: jest.fn().mockResolvedValue(findResult),
        findEx: jest.fn().mockResolvedValue(findResult),
        findOne: jest.fn().mockResolvedValue(findResult[0]),
        removeWhere: jest.fn(),
    };
}

function loadDriver(enabled) {
    const previous = process.env.SIT_OPT_ENGINE_CODE_CACHE;
    process.env.SIT_OPT_ENGINE_CODE_CACHE = enabled ? '1' : '0';
    const db = {
        users: collection([{ _id: 'one', activeSegments: [1] }]),
        'users.code': collection(),
        'users.console': collection([{ _id: 'console', expression: '1 + 1' }]),
        'users.power_creeps': collection(),
        'rooms.objects': collection([{ _id: 'controller', type: 'controller', room: 'W0N1' }]),
        'rooms.flags': collection(),
        rooms: collection(),
        transactions: collection(),
        'market.orders': collection(),
        'market.stats': collection(),
    };
    const env = {
        keys: {
            MEMORY: 'memory:',
            MEMORY_SEGMENTS: 'segments:',
            ROOM_STATUS_DATA: 'roomStatus',
            ACCESSIBLE_ROOMS: 'accessibleRooms',
            ROOM_EVENT_LOG: 'roomEvents',
        },
        get: jest.fn(async (key) => (key.startsWith('memory:') ? '{"alive":true}' : 'null')),
        hmget: jest.fn(async (key) => (key?.startsWith('segments:') ? ['kept'] : [])),
    };
    let subscription;
    const stop = jest.fn(() => {
        subscription.disconnect();
        subscription = undefined;
    });
    const pubsub = {
        sitWatchCode: jest.fn((invalidate, disconnect) => {
            subscription = { invalidate, disconnect };
            return stop;
        }),
    };
    let data;
    try {
        jest.isolateModules(() => {
            jest.doMock('@screeps/common', () => ({
                storage: { db, env, pubsub },
                configManager: { config: {} },
                getGametime: async () => 1,
            }));
            jest.doMock('@screeps/driver/lib/bulk', () => ({}));
            jest.doMock('@screeps/driver/lib/queue', () => ({}));
            jest.doMock('@screeps/driver/lib/index', () => ({
                mapById: (list) => Object.fromEntries(list.map((item) => [item._id, item])),
            }));
            data = require('@screeps/driver/lib/runtime/data');
        });
    } finally {
        if (previous === undefined) delete process.env.SIT_OPT_ENGINE_CODE_CACHE;
        else process.env.SIT_OPT_ENGINE_CODE_CACHE = previous;
    }
    return { data, db, pubsub, invalidate: (users) => subscription.invalidate(users), close: stop };
}

beforeAll(() => prepareEngineInstallation());

test('the disabled path reads active code on every call without subscribing', async () => {
    const { data, db, pubsub } = loadDriver(false);
    await data.get('one');
    await data.get('one');
    expect(db['users.code'].findOne.mock.calls).toEqual([
        [{ $and: [{ user: 'one' }, { activeWorld: true }] }],
        [{ $and: [{ user: 'one' }, { activeWorld: true }] }],
    ]);
    expect(pubsub.sitWatchCode).not.toHaveBeenCalled();
});

test('caches independently by user, including missing code, and keeps reading Memory, segments and console', async () => {
    const { data, db, invalidate } = loadDriver(true);
    const original = { modules: { a$DOT$b: 'one' }, timestamp: 3 };
    const read = db['users.code'].findOne;
    read.mockResolvedValueOnce(original).mockResolvedValueOnce(null);

    const first = await data.get('one');
    first.userCode['a.b'] = 'edited';
    expect(await data.get('two')).toMatchObject({ userCode: {}, userCodeTimestamp: 0 });
    expect(await data.get('two')).toMatchObject({ userCode: {}, userCodeTimestamp: 0 });
    expect(await data.get('one')).toMatchObject({
        userCode: { 'a.b': 'one' },
        userCodeTimestamp: 3,
        userMemory: { data: '{"alive":true}', userId: 'one' },
        memorySegments: { 1: 'kept' },
        consoleCommands: [{ _id: 'console', expression: '1 + 1' }],
    });
    expect(original.modules).toEqual({ a$DOT$b: 'one' });
    expect(db['users.console'].find).toHaveBeenCalledTimes(4);
    expect(read).toHaveBeenCalledTimes(2);

    invalidate(['one']);
    read.mockResolvedValueOnce({ modules: { main: 'new' }, timestamp: 4 });
    expect(await data.get('one')).toMatchObject({ userCode: { main: 'new' }, userCodeTimestamp: 4 });
    await data.get('two');
    expect(read).toHaveBeenCalledTimes(3);

    invalidate(null);
    await data.get('one');
    await data.get('two');
    expect(read).toHaveBeenCalledTimes(5);
});

test('shares the first load and retries after a storage rejection', async () => {
    const { data, db } = loadDriver(true);
    const read = db['users.code'].findOne.mockRejectedValueOnce(new Error('failed read'));
    await Promise.all([
        expect(data.get('one')).rejects.toThrow('failed read'),
        expect(data.get('one')).rejects.toThrow('failed read'),
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce({ modules: { main: 'retried' } });
    expect(await data.get('one')).toMatchObject({ userCode: { main: 'retried' } });
    expect(read).toHaveBeenCalledTimes(2);
});

test.each([false, true])('a late read joins the new generation after invalidation (rejected: %s)', async (reject) => {
    const { data, db, invalidate } = loadDriver(true);
    let finish;
    const pending = new Promise((resolve, rejectRead) => {
        finish = reject ? () => rejectRead(new Error('superseded read failed')) : resolve;
    });
    let started;
    const loading = new Promise((resolve) => {
        started = resolve;
    });
    const read = db['users.code'].findOne.mockImplementationOnce(() => {
        started();
        return pending;
    });
    const first = data.get('one');
    await loading;
    invalidate(['one']);
    read.mockResolvedValueOnce({ modules: { main: 'new' }, timestamp: 2 });
    expect(await data.get('one')).toMatchObject({ userCode: { main: 'new' }, userCodeTimestamp: 2 });
    finish({ modules: { main: 'old' }, timestamp: 1 });
    await expect(first).resolves.toMatchObject({ userCode: { main: 'new' }, userCodeTimestamp: 2 });
    expect(read).toHaveBeenCalledTimes(2);
});

test('disconnect clears the subscription and the same user ID reads fresh code from the next connection', async () => {
    const { data, db, pubsub, close } = loadDriver(true);
    db['users.code'].findOne.mockResolvedValueOnce({ modules: { main: 'previous world' }, timestamp: 99 });
    expect(await data.get('one')).toMatchObject({ userCode: { main: 'previous world' } });
    close();
    db['users.code'] = collection([{ modules: { main: 'next world' }, timestamp: 1 }]);
    expect(await data.get('one')).toMatchObject({ userCode: { main: 'next world' }, userCodeTimestamp: 1 });
    expect(pubsub.sitWatchCode).toHaveBeenCalledTimes(2);
    expect(db['users.code'].findOne).toHaveBeenCalledTimes(1);
});
