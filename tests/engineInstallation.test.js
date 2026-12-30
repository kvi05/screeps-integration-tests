'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveEngineInstallation, prepareEngineInstallation } = require('../src/lib/runtime/engineInstallation');
const manifest = require('../src/lib/runtime/engineManifest.json');

const MOCKUP = '@cool-andre/screeps-server-mockup';
const COMMON = '@screeps/common';
const DRIVER = '@screeps/driver';

let fixture;

function fakePackage(parent, name, version = manifest.packages[name].version) {
    const root = path.join(parent, 'node_modules', name);
    const entry = manifest.packages[name].entry;
    for (const relative of new Set([entry, ...Object.keys(manifest.files[name])])) {
        const file = path.join(root, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'throw new Error("vendor code must not load");');
    }
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version, main: entry }));
    return root;
}

function fakeInstallation() {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-engine-installation-'));
    for (const name of Object.keys(manifest.packages)) {
        fakePackage(fixture, name);
    }
    return path.join(fixture, 'entry.js');
}

afterEach(() => {
    if (fixture) {
        fs.rmSync(fixture, { recursive: true, force: true });
        fixture = undefined;
    }
});

test('checkout resolves pinned packages and real child entries without running their code', () => {
    const { inventory, driverDir } = prepareEngineInstallation();
    expect(inventory.packages).toEqual(manifest.packages);
    expect(inventory.roles).toMatchObject({
        mockup: { entry: 'dist/src/screepsServer.js' },
        storage: { entry: 'bin/start.js' },
        runner: { entry: 'dist/runner.js', dependencies: { [DRIVER]: manifest.packages[DRIVER] } },
        processor: { entry: 'dist/processor.js', dependencies: { [DRIVER]: manifest.packages[DRIVER] } },
    });
    expect(driverDir).toBe(path.dirname(require.resolve(`${DRIVER}/package.json`)));
});

test('reports the expected and actual version of an incompatible package', () => {
    const from = fakeInstallation();
    fakePackage(fixture, DRIVER, '99.0.0');
    expect(() => resolveEngineInstallation(from)).toThrow(
        expect.objectContaining({
            code: 'ENGINE_INSTALLATION_MISMATCH',
            why: expect.stringContaining(`expected ${manifest.packages[DRIVER].version}, found 99.0.0`),
        }),
    );
});

test('rejects a second physical copy even if it has exactly the same version', () => {
    const from = fakeInstallation();
    const mockup = path.join(fixture, 'node_modules', MOCKUP);
    fakePackage(mockup, COMMON);
    expect(() => resolveEngineInstallation(from)).toThrow(
        expect.objectContaining({
            code: 'ENGINE_INSTALLATION_MISMATCH',
            why: expect.stringContaining(`mockup → ${COMMON}: resolves to`),
        }),
    );
});

test('reports a missing child entry before it can be forked', () => {
    const from = fakeInstallation();
    fs.unlinkSync(path.join(fixture, 'node_modules', '@screeps/engine', 'dist/runner.js'));
    expect(() => resolveEngineInstallation(from)).toThrow(
        expect.objectContaining({
            code: 'ENGINE_INSTALLATION_MISMATCH',
            why: expect.stringContaining('runner → @screeps/engine/dist/runner.js'),
        }),
    );
});
