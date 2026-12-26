'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { architectureViolations } = require('./helpers/dependencies');

test('the library has no outward dependencies or cycles', () => {
    expect(architectureViolations(path.resolve(__dirname, '..'))).toEqual([]);
});

// Use real files to exercise the same resolver as the repository check.
function check(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-architecture-'));
    try {
        const manifest = {
            name: 'test-package',
            main: 'src/index.js',
            exports: { '.': './src/index.js', './api': './src/public/facade.js' },
        };
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
        for (const [file, contents] of Object.entries(files)) {
            const filename = path.join(root, file);
            fs.mkdirSync(path.dirname(filename), { recursive: true });
            fs.writeFileSync(filename, contents);
        }
        return architectureViolations(root);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

describe('CommonJS architecture checks', () => {
    test('fails if the scan found no library sources', () => {
        expect(() => check({})).toThrow('No JavaScript sources found under src/lib');
    });

    test('identifies a missing local dependency at its call site', () => {
        expect(() => check({ 'src/lib/a.js': "\nrequire('./missing')" })).toThrow(
            'src/lib/a.js:2:1 cannot resolve ./missing',
        );
    });

    test('reports a lazy import through a directory index, with both paths and the call site', () => {
        expect(
            check({
                'src/lib/world.js': "function pause() {\n    return require('../tools/viewer');\n}",
                'src/tools/viewer/index.js': '',
            }),
        ).toEqual(['Forbidden dependency: src/lib/world.js:2:12 -> src/tools/viewer/index.js']);
    });

    test.each([
        ['../../bin/run.js', 'bin/run.js'],
        ['..\\\\public\\\\facade', 'src/public/facade.js'],
        ['../index', 'src/index.js'],
        ['..', 'src/index.js'],
        ['../..', 'src/index.js'],
        ['test-package', 'src/index.js'],
        ['test-package/api', 'src/public/facade.js'],
    ])('resolves %s to %s', (request, target) => {
        expect(check({ 'src/lib/a.js': `require('${request}')`, [target]: '' })).toEqual([
            `Forbidden dependency: src/lib/a.js:1:1 -> ${target}`,
        ]);
    });

    test('reports the entire cycle without the path leading into it', () => {
        expect(
            check({
                'src/lib/0.js': "require('./a')",
                'src/lib/a.js': "require('./b')",
                'src/lib/b/index.js': "\nrequire('../c.js')",
                'src/lib/c.js': '() => require(`./a`)',
            }),
        ).toEqual(['Cycle: src/lib/a.js:1:1 -> src/lib/b/index.js:2:1 -> src/lib/c.js:1:7 -> src/lib/a.js']);
    });

    test('traces an outward dependency through a shared helper', () => {
        expect(
            check({
                'src/lib/a.js': "require('../shared')",
                'src/shared.js': "require('./tools/viewer')",
                'src/tools/viewer.js': '',
            }),
        ).toEqual(['Forbidden dependency: src/lib/a.js:1:1 -> src/shared.js:1:1 -> src/tools/viewer.js']);
    });

    test('allows adapter wiring and shared dependencies without executing source or guessing dynamic paths', () => {
        expect(
            check({
                'src/tools/viewer.js': "require('../lib/world')",
                'src/lib/world.js': `
                    /** @typedef {import('../tools/viewer').Viewer} Viewer */
                    // require('../tools/viewer')
                    const example = "require('../tools/viewer')";
                    function local(require) { require('../tools/viewer'); }
                    require('../tools/' + name);
                    require(\`../tools/\${name}\`);
                    require('test-package-external');
                    require('./adapter');
                    require('./shared');
                    throw new Error('must never be run');
                `,
                'src/lib/adapter.js': "require('./shared')",
                'src/lib/shared.js': '',
                'src/lib/dist/bundle.js': 'invalid JS',
                'src/lib/node_modules/dep/index.js': 'invalid JS',
            }),
        ).toEqual([]);
    });
});
