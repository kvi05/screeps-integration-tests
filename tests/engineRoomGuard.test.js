'use strict';

const { prepareEngineInstallation } = require('../src/lib/runtime/engineInstallation');
const { loadDriver } = require('./helpers/loadDriver');
const { measureRoomGuard } = require('../scripts/benchmark/roomGuardProbe');

beforeAll(() => prepareEngineInstallation());

let now;
beforeEach(() => {
    now = 100000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => jest.restoreAllMocks());

function accessibleReads(env) {
    return env.get.mock.calls.filter(([key]) => key === env.keys.ACCESSIBLE_ROOMS);
}

function holdRead(env) {
    const started = Promise.withResolvers();
    const result = Promise.withResolvers();
    const original = env.get.getMockImplementation();
    env.get.mockImplementation((key) => {
        if (key !== env.keys.ACCESSIBLE_ROOMS) return original(key);
        started.resolve();
        return result.promise;
    });
    return { started: started.promise, ...result, restore: () => env.get.mockImplementation(original) };
}

test('shares cold and refresh reads and starts the strict TTL at successful completion', async () => {
    const { data, env } = loadDriver({ engineRoomGuard: true });
    const cold = holdRead(env);
    const first = [data.get('one'), data.get('two'), data.get('three')];
    await cold.started;
    now += 20000;
    expect(accessibleReads(env)).toHaveLength(1);
    cold.resolve('["W0N1"]');
    for (const result of await Promise.all(first)) {
        expect(result).toMatchObject({ accessibleRooms: '["W0N1"]' });
        expect(result.sitMissingAccessibleRooms).not.toBe(true);
    }
    cold.restore();
    env.get.mockImplementation((key) => Promise.resolve(key === env.keys.ACCESSIBLE_ROOMS ? '["W1N1"]' : 'null'));
    now += 60000;
    expect(await data.get('one')).toMatchObject({ accessibleRooms: '["W0N1"]' });
    expect(accessibleReads(env)).toHaveLength(1);

    now++;
    const refresh = holdRead(env);
    const next = [data.get('one'), data.get('two'), data.get('three')];
    await refresh.started;
    now += 15000;
    expect(accessibleReads(env)).toHaveLength(2);
    refresh.resolve('["W1N1"]');
    for (const result of await Promise.all(next)) {
        expect(result).toMatchObject({ accessibleRooms: '["W1N1"]' });
    }
    refresh.restore();
    now += 60000;
    expect(await data.get('one')).toMatchObject({ accessibleRooms: '["W1N1"]' });
    expect(accessibleReads(env)).toHaveLength(2);
    now++;
    await data.get('one');
    expect(accessibleReads(env)).toHaveLength(3);
});

test.each([false, true])('all consumers see a failed read and can retry (refresh: %s)', async (refresh) => {
    const { data, env } = loadDriver({ engineRoomGuard: true });
    if (refresh) {
        const original = env.get.getMockImplementation();
        env.get.mockImplementation((key) =>
            key === env.keys.ACCESSIBLE_ROOMS ? Promise.resolve('["W0N1"]') : original(key),
        );
        await data.get('one');
        now += 60001;
    }
    const pending = holdRead(env);
    const results = Promise.allSettled([data.get('one'), data.get('two'), data.get('three')]);
    await pending.started;
    const error = new Error('accessible rooms unavailable');
    pending.reject(error);
    expect(await results).toEqual(Array(3).fill({ status: 'rejected', reason: error }));
    expect(accessibleReads(env)).toHaveLength(refresh ? 2 : 1);
    pending.restore();
    env.get.mockImplementation((key) => Promise.resolve(key === env.keys.ACCESSIBLE_ROOMS ? '["W2N1"]' : 'null'));
    expect(await data.get('one')).toMatchObject({ accessibleRooms: '["W2N1"]' });
    expect(accessibleReads(env)).toHaveLength(refresh ? 3 : 2);
});

test.each([null, undefined, '', 'null'])('missing value %p is marked and retried', async (value) => {
    const { data, env } = loadDriver({ engineRoomGuard: true });
    const original = env.get.getMockImplementation();
    let rooms = value;
    env.get.mockImplementation((key) => (key === env.keys.ACCESSIBLE_ROOMS ? Promise.resolve(rooms) : original(key)));
    expect(await data.get('one')).toMatchObject({ accessibleRooms: '[]', sitMissingAccessibleRooms: true });
    rooms = '["W0N1"]';
    const result = await data.get('one');
    expect(result.accessibleRooms).toBe(rooms);
    expect(result.sitMissingAccessibleRooms).not.toBe(true);
    expect(accessibleReads(env)).toHaveLength(2);
});

test('a valid empty list is cached', async () => {
    const { data, env } = loadDriver({ engineRoomGuard: true });
    const original = env.get.getMockImplementation();
    env.get.mockImplementation((key) => (key === env.keys.ACCESSIBLE_ROOMS ? Promise.resolve('[]') : original(key)));
    const result = await data.get('one');
    expect(result.accessibleRooms).toBe('[]');
    expect(result.sitMissingAccessibleRooms).not.toBe(true);
    await data.get('two');
    expect(accessibleReads(env)).toHaveLength(1);
});

test.each([false, true])('disabled guard retains legacy caching (reset active rooms: %s)', async (reset) => {
    const { data, env } = loadDriver({ engineResetActiveRooms: reset });
    const cold = holdRead(env);
    const first = data.get('one');
    await cold.started;
    const concurrent = await data.get('two');
    expect(concurrent.accessibleRooms).toBeUndefined();
    expect(concurrent.sitMissingAccessibleRooms).toBeUndefined();
    cold.resolve('["W0N1"]');
    expect(await first).toMatchObject({ accessibleRooms: '["W0N1"]' });
    now += 60000;
    const result = await data.get('two');
    expect(result.accessibleRooms).toBe('["W0N1"]');
    expect(result.sitMissingAccessibleRooms).toBeUndefined();
    expect(accessibleReads(env)).toHaveLength(1);
    now++;
    await data.get('one');
    expect(accessibleReads(env)).toHaveLength(2);
});

function probeStorage() {
    let rooms = '["W0N1"]';
    return {
        keys: { ACCESSIBLE_ROOMS: 'rooms' },
        get: jest.fn(async () => rooms),
        set: jest.fn(async (_, value) => {
            rooms = value;
        }),
    };
}

test.each([false, true])(
    'probe distinguishes missing and stale responses from warm hits (guard: %s)',
    async (enabled) => {
        const result = await measureRoomGuard(probeStorage(), { SIT_OPT_ENGINE_ROOM_GUARD: enabled ? '1' : '0' }, 2);
        const refresh = { count: 2, reads: 2, errors: enabled ? 0 : 6, errorRate: enabled ? 0 : 0.75 };
        expect(result).toMatchObject({
            valid: true,
            effective: enabled,
            cold: refresh,
            expired: refresh,
            warm: { count: 2, reads: 0, errors: 0, errorRate: 0 },
        });
    },
);

test('probe restores the accessible list if a refresh fails', async () => {
    const env = probeStorage();
    env.get
        .mockResolvedValueOnce('["W0N1"]')
        .mockResolvedValueOnce('["W0N1"]')
        .mockRejectedValueOnce(new Error('lost'));
    await expect(measureRoomGuard(env, { SIT_OPT_ENGINE_ROOM_GUARD: '1' }, 1)).rejects.toThrow('lost');
    expect(env.set).toHaveBeenLastCalledWith('rooms', '["W0N1"]');
});
