'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { FrameworkError } = require('../errors');
const manifest = require('./engineManifest.json');
const { installEnginePatches } = require('./enginePatches');

const MOCKUP = '@cool-andre/screeps-server-mockup';
const COMMON = '@screeps/common';
const DRIVER = '@screeps/driver';
const ENGINE = '@screeps/engine';
const STORAGE = '@screeps/storage';
const SCREEPS = 'screeps';

function installationError(why, cause) {
    const error = new FrameworkError('ENGINE_INSTALLATION_MISMATCH', null, { why });
    if (cause) {
        error.cause = cause;
    }
    return error;
}

function resolveRolePackage(from, role, name, expected, installed) {
    try {
        const packageJson = fs.realpathSync(from.resolve(`${name}/package.json`));
        const root = path.dirname(packageJson);
        const { version } = JSON.parse(fs.readFileSync(packageJson, 'utf8'));
        const entry = fs.realpathSync(from.resolve(name));
        if (version !== expected.version) {
            throw new Error(`expected ${expected.version}, found ${version} at ${root}`);
        }
        if (entry !== path.join(root, expected.entry)) {
            throw new Error(`expected entry ${expected.entry}, found ${entry}`);
        }
        if (installed && installed.root !== root) {
            throw new Error(`resolves to ${root}, expected the same installation as SIT at ${installed.root}`);
        }
        return { root, version, entry: expected.entry };
    } catch (error) {
        throw installationError(`${role} → ${name}: ${error.message}`, error);
    }
}

/**
 * Inspect the installed vendors without loading their code or native modules.
 * The inventory is independent of the absolute checkout or installation path.
 *
 * @param {string} [fromFile] Absolute resolution origin (used by tests)
 * @returns {{driverDir: string, roots: Record<string, string>, inventory: object}}
 */
function resolveEngineInstallation(fromFile = __filename) {
    const sit = createRequire(fromFile);
    const packages = Object.fromEntries(
        Object.entries(manifest.packages).map(([name, expected]) => [
            name,
            resolveRolePackage(sit, 'SIT', name, expected),
        ]),
    );
    const roles = {};

    function inspect(role, owner, entry, dependencies) {
        const entryPath = path.join(packages[owner].root, entry);
        const resolved = {};
        try {
            if (fs.realpathSync(entryPath) !== entryPath || !fs.statSync(entryPath).isFile()) {
                throw new Error(`expected a regular entry file at ${entryPath}`);
            }
        } catch (error) {
            throw installationError(`${role} → ${owner}/${entry}: ${error.message}`, error);
        }
        const from = createRequire(entryPath);
        for (const name of dependencies) {
            const pkg = resolveRolePackage(from, role, name, manifest.packages[name], packages[name]);
            resolved[name] = { version: pkg.version, entry: pkg.entry };
        }
        roles[role] = { owner, entry, dependencies: resolved };
    }

    // Follow the mockup fork paths and the vendor modules making the actual require() calls.
    inspect('mockup', MOCKUP, 'dist/src/screepsServer.js', [COMMON, DRIVER, ENGINE, STORAGE, SCREEPS]);
    inspect('storage', STORAGE, 'bin/start.js', []);
    inspect('storage implementation', STORAGE, 'lib/index.js', [COMMON]);
    inspect('runner', ENGINE, 'dist/runner.js', [DRIVER]);
    inspect('processor', ENGINE, 'dist/processor.js', [DRIVER]);
    inspect('runner and processor driver loader', ENGINE, 'dist/utils.js', [DRIVER]);
    inspect('global processor driver loader', ENGINE, 'src/utils.js', [DRIVER]);
    inspect('driver', DRIVER, 'lib/index.js', [COMMON]);
    inspect('driver runtime', DRIVER, 'lib/runtime/make.js', [COMMON, ENGINE]);
    inspect('runtime bundle builder', SCREEPS, 'postinstall.js', [DRIVER]);

    const roots = Object.fromEntries(Object.entries(packages).map(([name, { root }]) => [name, root]));
    const inventory = {
        packages: Object.fromEntries(
            Object.entries(packages).map(([name, { version, entry }]) => [name, { version, entry }]),
        ),
        roles,
    };
    return { driverDir: roots[DRIVER], roots, inventory };
}

/** Verify the role layout and prepare the entire patch set before loading the engine. */
function prepareEngineInstallation() {
    const installation = resolveEngineInstallation();
    installEnginePatches(installation.roots, manifest);
    return installation;
}

module.exports = { prepareEngineInstallation, resolveEngineInstallation };
