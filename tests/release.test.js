'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
    checkSource,
    versionOf,
    checkArchive,
    integrity,
    publicationState,
    registryState,
    checkTools,
} = require('../scripts/release');

const name = 'screeps-integration-tests';
const repo = 'kvi05/' + name;
const tag = 'v3.2.0';
const sha = 'a'.repeat(40);
const run = {
    head_repository: { full_name: repo },
    head_sha: sha,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    run_number: 1,
};
const digest = integrity(Buffer.from('tested'));

test.each(['3.2.0', 'v3.2', 'v03.2.0', 'v3.2.0-rc.1', 'v3.2.0+build', 'refs/tags/v3.2.0', 'v3.2.0\n'])(
    'rejects invalid tag %j',
    (value) => {
        expect(() => versionOf(value)).toThrow('stable tag');
    },
);

test('rejects a moved tag and requires the latest same-repository CI for the exact commit', () => {
    expect(versionOf(tag)).toBe('3.2.0');
    checkSource(tag, sha, sha, [run]);
    checkSource(tag, sha, sha, [{ ...run, event: 'workflow_dispatch' }]);
    expect(() => checkSource(tag, sha, 'b'.repeat(40), [run])).toThrow('SHA');
    for (const runs of [
        [],
        [{ ...run, head_sha: 'b'.repeat(40) }],
        [{ ...run, event: 'pull_request' }],
        [{ ...run, head_repository: { full_name: 'fork' } }],
        [run, { ...run, run_number: 2, conclusion: 'failure' }],
        [{ ...run, status: 'in_progress' }],
    ]) {
        expect(() => checkSource(tag, sha, sha, runs)).toThrow('ci.yml');
    }
});

test('requires a supported toolchain', () => {
    checkTools('24.0.0', '11.5.1');
    checkTools('24.21.0', '11.19.0');
    expect(() => checkTools('24.0.0', '11.5.0')).toThrow('npm');
    expect(() => checkTools('22.12.0', '11.5.1')).toThrow('Node');
});

test('checks the embedded manifest and detects a modified tarball before publishing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-release-'));
    const archive = path.join(dir, 'package.tgz');
    try {
        fs.mkdirSync(path.join(dir, 'package'));
        fs.writeFileSync(
            path.join(dir, 'package/package.json'),
            JSON.stringify({ name, version: '3.2.0', repository: { url: 'git+https://github.com/' + repo + '.git' } }),
        );
        execFileSync('tar', ['-czf', 'package.tgz', 'package/package.json'], { cwd: dir });
        const expected = integrity(fs.readFileSync(archive));
        expect(checkArchive(tag, archive, expected)).toBe(expected);
        expect(() => checkArchive('v3.2.1', archive, expected)).toThrow('version mismatch');
        fs.appendFileSync(archive, 'changed');
        expect(() => checkArchive(tag, archive, expected)).toThrow('integrity mismatch');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('retry skips only identical published bytes and never overwrites a version', () => {
    const metadata = { name, versions: {}, 'dist-tags': { latest: '3.1.0' } };
    const decide = () => publicationState(metadata, '3.2.0', digest);
    expect(decide()).toBe('missing');
    metadata.versions['3.2.0'] = { dist: { integrity: digest } };
    expect(decide()).toBe('published');
    metadata.versions['3.2.0'].dist.integrity = 'different';
    expect(decide).toThrow('different integrity');
    delete metadata.versions['3.2.0'].dist.integrity;
    expect(decide).toThrow('different integrity');
    expect(() => publicationState(metadata, '3.0.0', digest)).toThrow('backwards');
    expect(() => publicationState({ name }, '3.2.0', digest)).toThrow('Incomplete');
});

test('registry errors block publication and confirmation requires the tested bytes at latest', async () => {
    const version = '3.2.0';
    const metadata = {
        name,
        versions: {},
        'dist-tags': { latest: '3.1.0' },
    };
    const request = async () => ({ ok: true, json: async () => metadata });
    await expect(registryState(version, digest, false, async () => ({ ok: false, status: 404 }))).rejects.toThrow(
        '404',
    );
    await expect(registryState(version, digest, true, request)).rejects.toThrow('missing from npm');
    metadata.versions[version] = { dist: { integrity: digest } };
    await expect(registryState(version, digest, false, request)).resolves.toBe('published');
    await expect(registryState(version, digest, true, request)).rejects.toThrow('latest');
    metadata['dist-tags'].latest = version;
    await expect(registryState(version, digest, true, request)).resolves.toBe('published');
});
