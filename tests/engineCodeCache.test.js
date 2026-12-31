'use strict';

const { prepareEngineInstallation } = require('../src/lib/runtime/engineInstallation');
const { collection, loadDriver } = require('./helpers/loadDriver');

beforeAll(() => prepareEngineInstallation());

test('the disabled path reads active code on every call without subscribing', async () => {
    const { data, db, pubsub } = loadDriver();
    await data.get('one');
    await data.get('one');
    expect(db['users.code'].findOne.mock.calls).toEqual([
        [{ $and: [{ user: 'one' }, { activeWorld: true }] }],
        [{ $and: [{ user: 'one' }, { activeWorld: true }] }],
    ]);
    expect(pubsub.sitWatchCode).not.toHaveBeenCalled();
});

test('caches independently by user, including missing code, and keeps reading Memory, segments and console', async () => {
    const { data, db, invalidate } = loadDriver({ engineCodeCache: true });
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
    const { data, db } = loadDriver({ engineCodeCache: true });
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
    const { data, db, invalidate } = loadDriver({ engineCodeCache: true });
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
    const { data, db, pubsub, close } = loadDriver({ engineCodeCache: true });
    db['users.code'].findOne.mockResolvedValueOnce({ modules: { main: 'previous world' }, timestamp: 99 });
    expect(await data.get('one')).toMatchObject({ userCode: { main: 'previous world' } });
    close();
    db['users.code'] = collection([{ modules: { main: 'next world' }, timestamp: 1 }]);
    expect(await data.get('one')).toMatchObject({ userCode: { main: 'next world' }, userCodeTimestamp: 1 });
    expect(pubsub.sitWatchCode).toHaveBeenCalledTimes(2);
    expect(db['users.code'].findOne).toHaveBeenCalledTimes(1);
});
