'use strict';

/* global jest */

function collection(findResult = []) {
    return {
        find: jest.fn().mockResolvedValue(findResult),
        findEx: jest.fn().mockResolvedValue(findResult),
        findOne: jest.fn().mockResolvedValue(findResult[0]),
        removeWhere: jest.fn(),
    };
}

function loadDriver({ engineCodeCache = false, engineRoomGuard = false, engineResetActiveRooms = false } = {}) {
    const flags = {
        SIT_OPT_ENGINE_CODE_CACHE: engineCodeCache,
        SIT_OPT_ENGINE_ROOM_GUARD: engineRoomGuard,
        SIT_OPT_ENGINE_RESET_ACTIVE_ROOMS: engineResetActiveRooms,
    };
    const previous = { ...process.env };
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
        for (const [name, enabled] of Object.entries(flags)) process.env[name] = enabled ? '1' : '0';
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
        for (const name of Object.keys(flags)) {
            if (previous[name] === undefined) delete process.env[name];
            else process.env[name] = previous[name];
        }
    }
    return { data, db, env, pubsub, invalidate: (users) => subscription.invalidate(users), close: stop };
}

module.exports = { collection, loadDriver };
