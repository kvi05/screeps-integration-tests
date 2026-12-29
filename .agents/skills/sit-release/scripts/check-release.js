'use strict';

// Run from the repository root. Stdout is the body for gh release create --notes-file.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const read = (file) => fs.readFileSync(file, 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
const version = process.argv[2];
const repo = 'https://github.com/kvi05/screeps-integration-tests';

assert.ok(version && !version.startsWith('v'), 'Pass the target version without v');
assert.equal(pkg.name, 'screeps-integration-tests');
assert.equal(pkg.repository.url, 'git+' + repo + '.git');
for (const item of [pkg, lock, lock.packages['']]) {
    assert.equal(item.name, pkg.name);
    assert.equal(item.version, version, 'Release version mismatch');
}
for (const file of [...Object.values(pkg.exports), ...Object.values(pkg.bin)]) {
    assert.ok(fs.statSync(file).isFile(), file);
}

const log = read('CHANGELOG.md').replaceAll('\r\n', '\n');
const headings = [...log.matchAll(/^## \[([^\]]+)\](.*)$/gm)];
const names = headings.map((match) => match[1]);
assert.deepEqual(names.slice(0, 2), ['Unreleased', version], 'Expected the new version immediately after Unreleased');
assert.equal(new Set(names).size, names.length, 'Duplicate changelog heading');
const date = headings[1][2].match(/^ [—-] (\d{4}-\d{2}-\d{2})$/)?.[1];
assert.ok(date && new Date(date).toISOString().slice(0, 10) === date, 'Invalid release date');
const notes = log.slice(headings[1].index + headings[1][0].length, headings[2].index).trim();
assert.match(notes, /^- \S/m, 'Empty release notes');
assert.doesNotMatch(notes, /\b(TODO|TBD)\b/);
for (const [label, target] of [
    ['Unreleased', 'compare/v' + version + '...HEAD'],
    [version, 'releases/tag/v' + version],
]) {
    const links = log.split('\n').filter((line) => line.startsWith('[' + label + ']:'));
    assert.deepEqual(links, ['[' + label + ']: ' + repo + '/' + target]);
}
const subjects = execFileSync('git', ['log', '--format=%s', 'v' + names[2] + '..HEAD'], { encoding: 'utf8' });
for (const [, number, url] of notes.matchAll(/\[#(\d+)\]\(([^)]+)\)/g)) {
    assert.equal(url, repo + '/pull/' + number);
    assert.ok(
        subjects.includes('Merge pull request #' + number + ' ') || subjects.includes('(#' + number + ')'),
        'Check PR #' + number + ' against the release range',
    );
}
console.log(notes);
