'use strict';

// Release gates use only Node built-ins and git/tar available on the hosted runner.
// No package installation or lifecycle hooks run in the job with OIDC access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const name = 'screeps-integration-tests';
const repo = 'kvi05/' + name;
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const exec = (command, ...args) => execFileSync(command, args, { encoding: 'utf8' }).trim();

function versionOf(tag) {
    assert.match(tag, stable, 'Expected a stable tag vMAJOR.MINOR.PATCH');
    return tag.slice(1);
}

function checkSource(tag, sha, expectedSha, runs) {
    versionOf(tag);
    assert.match(sha, /^[a-f0-9]{40}$/);
    assert.equal(sha, expectedSha, 'Tag and release SHA differ');
    const eligible = runs.filter(
        (run) =>
            run.head_sha === sha &&
            run.head_repository?.full_name === repo &&
            ['push', 'workflow_dispatch'].includes(run.event),
    );
    const latest = eligible.sort((a, b) => b.run_number - a.run_number)[0];
    assert.ok(
        latest && latest.status === 'completed' && latest.conclusion === 'success',
        'The latest push or manual ci.yml run for this SHA must have succeeded',
    );
}

function checkManifest(tag, manifest) {
    assert.equal(manifest.name, name, 'Unexpected package');
    assert.equal(manifest.version, versionOf(tag), 'Package version mismatch');
    assert.equal(manifest.repository?.url, 'git+https://github.com/' + repo + '.git', 'Repository mismatch');
}

function integrity(bytes) {
    return 'sha512-' + createHash('sha512').update(bytes).digest('base64');
}

function checkArchive(tag, file, expected) {
    const bytes = fs.readFileSync(file);
    const actual = integrity(bytes);
    assert.equal(actual, expected, 'Archive integrity mismatch');
    const manifest = execFileSync('tar', ['-xzOf', '-', 'package/package.json'], {
        input: bytes,
        encoding: 'utf8',
    });
    checkManifest(tag, JSON.parse(manifest));
    return actual;
}

// A registry failure must never be treated as an unpublished version.
function publicationState(metadata, version, expected) {
    assert.equal(metadata.name, name);
    assert.ok(
        metadata.versions &&
            typeof metadata.versions === 'object' &&
            !Array.isArray(metadata.versions) &&
            metadata['dist-tags']?.latest,
        'Incomplete registry metadata',
    );
    if (Object.hasOwn(metadata.versions, version)) {
        assert.equal(
            metadata.versions[version].dist?.integrity,
            expected,
            'npm version exists with different integrity',
        );
        return 'published';
    }
    const latest = metadata['dist-tags'].latest;
    versionOf('v' + latest);
    const current = latest.split('.').map(Number);
    const delta = version
        .split('.')
        .map((v, i) => Number(v) - current[i])
        .find((n) => n !== 0);
    assert.ok(delta > 0, 'Refusing to move latest backwards');
    return 'missing';
}

async function registryState(version, expected, confirm, request = fetch) {
    const response = await request('https://registry.npmjs.org/' + name, {
        cache: 'no-store',
        signal: AbortSignal.timeout(30000),
    });
    assert.ok(response.ok, 'Registry query failed: ' + response.status);
    const metadata = await response.json();
    const state = publicationState(metadata, version, expected);
    if (confirm) {
        assert.equal(state, 'published', 'Version missing from npm');
        assert.equal(metadata['dist-tags'].latest, version, 'Check npm latest before retrying');
    }
    return state;
}

function checkTools(nodeVersion, npmVersion) {
    assert.match(nodeVersion, /^24\./, 'Use Node 24');
    const [major, minor, patch] = versionOf('v' + npmVersion)
        .split('.')
        .map(Number);
    assert.ok(
        major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))),
        'Trusted Publishing requires npm >=11.5.1',
    );
}

async function main() {
    const [, , mode, file, expected] = process.argv;
    const tag = process.env.RELEASE_TAG;
    const version = versionOf(tag);
    if (mode === 'source') {
        checkTools(process.versions.node, exec('npm', '--version'));
        const sha = exec('git', 'rev-parse', '--verify', 'refs/tags/' + tag + '^{commit}');
        const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
        if (!manual) {
            assert.equal(process.env.GITHUB_EVENT_NAME, 'release');
            assert.equal(process.env.GITHUB_REF, 'refs/tags/' + tag);
            const release = JSON.parse(exec('gh', 'api', 'repos/' + repo + '/releases/tags/' + tag));
            const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
            assert.equal(release.id, event.release.id, 'Release replaced');
            assert.equal(release.draft, false);
            assert.equal(release.prerelease, false);
        }
        const remote = exec('gh', 'api', 'repos/' + repo + '/commits/refs/tags/' + tag, '--jq', '.sha');
        assert.equal(remote, sha, 'Remote tag moved');
        const runs = JSON.parse(
            exec(
                'gh',
                'api',
                'repos/' + repo + '/actions/workflows/ci.yml/runs?head_sha=' + sha + '&per_page=100',
                '--jq',
                '.workflow_runs | map({head_sha,head_repository:{full_name:.head_repository.full_name},event,run_number,status,conclusion})',
            ),
        );
        checkSource(tag, sha, manual ? sha : process.env.GITHUB_SHA, runs);
        fs.appendFileSync(process.env.GITHUB_OUTPUT, 'sha=' + sha + '\nversion=' + version + '\n');
        return;
    }
    assert.ok(['archive', 'registry', 'confirm'].includes(mode), 'Unknown release step');
    const digest = checkArchive(tag, file, expected);
    console.log(tag, digest);
    if (mode === 'archive') return;
    const state = await registryState(version, digest, mode === 'confirm');
    console.log('npm:', state);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'state=' + state + '\n');
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = { versionOf, checkSource, checkTools, integrity, checkArchive, publicationState, registryState };
