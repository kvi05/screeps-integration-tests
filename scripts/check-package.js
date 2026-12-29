'use strict';

// Run against the installed tarball, outside the source checkout.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function checkPackage(root) {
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
}

checkPackage(path.resolve(process.argv[2])).catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
