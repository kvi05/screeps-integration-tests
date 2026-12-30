'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { checkEnginePatches, installEnginePatches } = require('../src/lib/runtime/enginePatches');

const MOCKUP = '@cool-andre/screeps-server-mockup';
const DRIVER = '@screeps/driver';
const original = '// before\n';
const updated = '// after\n';
const hash = (text) => createHash('sha256').update(text).digest('hex');
const withReason = (why) =>
    expect.objectContaining({ code: 'ENGINE_INSTALLATION_MISMATCH', why: expect.stringContaining(why) });
let root, roots, manifest, firstFile, secondFile, lock;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-engine-patches-'));
    roots = { [MOCKUP]: path.join(root, 'mockup'), [DRIVER]: path.join(root, 'driver') };
    for (const dir of Object.values(roots)) {
        fs.mkdirSync(dir);
    }
    const patch = () => ({
        sha256: hash(updated),
        edits: [{ from: 'before', to: 'after' }],
        origin: 'synthetic fixture',
        license: 'MIT',
    });
    manifest = {
        files: { [MOCKUP]: { 'one.js': hash(original) }, [DRIVER]: { 'two.js': hash(original) } },
        patches: { [MOCKUP]: { 'one.js': patch() }, [DRIVER]: { 'two.js': patch() } },
    };
    firstFile = path.join(roots[MOCKUP], 'one.js');
    secondFile = path.join(roots[DRIVER], 'two.js');
    lock = path.join(roots[MOCKUP], '.sit-engine-patches.lock');
    fs.writeFileSync(firstFile, '// before\r\n');
    fs.writeFileSync(secondFile, original);
});

afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

test('installs exact edits with varied line endings and repeats without writing', () => {
    expect(() => checkEnginePatches(roots, manifest)).toThrow(withReason('required engine patches are missing'));
    manifest.patches[MOCKUP]['one.js'].edits = [{ from: 'before\r\n', to: 'after\r\n' }];
    installEnginePatches(roots, manifest);
    expect(fs.readFileSync(firstFile, 'utf8')).toBe('// after\r\n');
    expect(fs.readFileSync(secondFile, 'utf8')).toBe(updated);
    expect(fs.existsSync(lock)).toBe(false);
    checkEnginePatches(roots, manifest);

    const rename = jest.spyOn(fs, 'renameSync');
    installEnginePatches(roots, manifest);
    expect(rename).not.toHaveBeenCalled();
});

test('checks every edit context before writing any file', () => {
    manifest.patches[DRIVER]['two.js'].edits[0].from = 'wrong context';
    const rename = jest.spyOn(fs, 'renameSync');
    expect(() => installEnginePatches(roots, manifest)).toThrow(
        withReason('two.js: patch context must occur exactly once'),
    );
    expect(rename).not.toHaveBeenCalled();
    expect(fs.existsSync(lock)).toBe(false);
});

test('rejects patching a module already loaded in the current process', () => {
    require(firstFile);
    expect(() => installEnginePatches(roots, manifest)).toThrow(withReason('is already loaded'));
    expect(fs.readFileSync(firstFile, 'utf8')).toBe('// before\r\n');
    expect(fs.existsSync(lock)).toBe(false);
});

test('rejects a partially applied set or an interrupted transaction at launch', () => {
    fs.writeFileSync(secondFile, updated);
    expect(() => checkEnginePatches(roots, manifest)).toThrow(withReason('partially installed'));
    expect(() => installEnginePatches(roots, manifest)).toThrow(withReason('partially installed'));
    fs.mkdirSync(lock);
    expect(() => checkEnginePatches(roots, manifest)).toThrow(withReason('installation is active or was interrupted'));
});

test('rechecks the complete set after another process releases the patch lock', () => {
    fs.mkdirSync(lock);
    const attempt = jest.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
        fs.writeFileSync(firstFile, updated);
        fs.writeFileSync(secondFile, updated);
        fs.rmdirSync(lock);
        throw Object.assign(new Error('lock existed'), { code: 'EEXIST' });
    });
    const rename = jest.spyOn(fs, 'renameSync');
    installEnginePatches(roots, manifest);
    expect(attempt.mock.calls).toEqual([[lock], [lock]]);
    expect(rename).not.toHaveBeenCalled();
    expect(fs.existsSync(lock)).toBe(false);
    checkEnginePatches(roots, manifest);
});

test('rolls back earlier files after one replacement fails, then allows a retry', () => {
    const rename = fs.renameSync;
    const spy = jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
        expect(fs.existsSync(lock)).toBe(true);
        if (target === secondFile) {
            throw new Error('injected rename failure');
        }
        rename(source, target);
    });
    expect(() => installEnginePatches(roots, manifest)).toThrow(withReason('injected rename failure'));
    spy.mockRestore();
    expect(fs.readFileSync(firstFile, 'utf8')).toBe('// before\r\n');
    expect(fs.readdirSync(roots[DRIVER])).toEqual(['two.js']);
    expect(fs.existsSync(lock)).toBe(false);
    installEnginePatches(roots, manifest);
    checkEnginePatches(roots, manifest);
});

test('keeps the lock and refuses launch when rollback cannot repair the tree', () => {
    const rename = fs.renameSync;
    jest.spyOn(fs, 'renameSync')
        .mockImplementationOnce(rename)
        .mockImplementation(() => {
            throw new Error('injected rename failure');
        });
    expect(() => installEnginePatches(roots, manifest)).toThrow(withReason('rollback failed'));
    expect(() => checkEnginePatches(roots, manifest)).toThrow(withReason('installation is active or was interrupted'));
});
