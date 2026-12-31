'use strict';

// Run against the installed tarball, outside the source checkout.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

async function checkPackage(root, compareCheckout) {
    const engineModule = path.join(root, 'src/lib/runtime/engineInstallation.js');
    // The publish workflow also validates historical tags and does not install checkout dependencies.
    const checkEngine = compareCheckout || fs.existsSync(engineModule);

    const { resolveConfig } = require(path.join(root, 'src/lib/config/config.js'));
    const { config } = resolveConfig(['demo', '--viewer']);
    assert.equal(config.only, 'smoke-empty');
    assert.ok(fs.existsSync(path.join(config.distDir, 'main.js')));
    assert.ok(fs.existsSync(path.join(config.scenariosDir, 'smoke-empty.scenario.js')));
    assert.ok(!fs.existsSync(path.join(root, 'src/tools/viewer/client')));
    for (const entry of ['.agents', '.github', 'AGENTS.md', 'tasks', 'backlog']) {
        assert.ok(!fs.existsSync(path.join(root, entry)), `Unexpected package entry: ${entry}`);
    }

    const { createUiServer } = require(path.join(root, 'src/tools/viewer/server.js'));
    const server = await createUiServer();
    try {
        const url = `http://127.0.0.1:${server.port}/`;
        const page = await fetch(url);
        assert.equal(page.status, 200);
        const html = await page.text();
        const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(js|css))"/g)];
        assert.deepEqual(new Set(assets.map((m) => m[2])), new Set(['js', 'css']));
        for (const [, file, ext] of assets) {
            const response = await fetch(new URL(file, url));
            assert.equal(response.status, 200, file);
            // A missing file may receive the SPA fallback with a 200 status.
            assert.match(response.headers.get('content-type'), ext === 'js' ? /javascript/ : /text\/css/, file);
            assert.ok((await response.text()).length > 0, file);
        }
    } finally {
        await server.close();
    }

    if (!checkEngine) {
        return;
    }

    // Resolve public exports from the installed package, as a consumer would.
    const installedRequire = createRequire(path.join(root, 'package.json'));
    const { createWorld, spec } = installedRequire('screeps-integration-tests');
    const { assertBotWorked, assertNoErrors } = installedRequire('screeps-integration-tests/assertions');
    const ticks = 5;
    const { LEGACY_OPTIMIZATIONS } = require(path.join(root, 'src/lib/config/optimizations'));
    const hasEngineSession = fs.existsSync(path.join(root, 'src/lib/runtime/engineSession.js'));
    for (const engineInProcess of hasEngineSession ? [false, true] : [false]) {
        const world = await createWorld({
            rooms: [spec.baseRoom('W0N1')],
            bots: [{ username: 'bot', rooms: 'W0N1' }],
            distDir: config.distDir,
            ticks,
            optimizations: { ...LEGACY_OPTIMIZATIONS, engineInProcess },
        });
        try {
            if (engineInProcess) assert.ok(world.server.processes.engine_session?.pid);
            await world.run();
            assertBotWorked(world.report);
            assertNoErrors(world.report);
            assert.equal(world.report.ticksRun, ticks);
        } finally {
            await world.dispose();
        }
    }

    if (compareCheckout) {
        const installedInstallation = require(engineModule).resolveEngineInstallation();
        const sourceInstallation = require('../src/lib/runtime/engineInstallation').resolveEngineInstallation();
        assert.deepEqual(
            installedInstallation.inventory,
            sourceInstallation.inventory,
            'Installed engine inventory differs',
        );
    }
}

checkPackage(path.resolve(process.argv[2]), process.argv.includes('--compare-checkout')).then(
    () => process.exit(0),
    (error) => {
        console.error(error);
        process.exit(1);
    },
);
