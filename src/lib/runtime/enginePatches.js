'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { FrameworkError } = require('../errors');

const MOCKUP = '@cool-andre/screeps-server-mockup';
const LOCK = '.sit-engine-patches.lock';
const LOCK_TIMEOUT_MS = 15_000;
const lockWait = new Int32Array(new SharedArrayBuffer(4));

function patchError(why, cause) {
    const error = new FrameworkError('ENGINE_INSTALLATION_MISMATCH', null, { why });
    if (cause) {
        error.cause = cause;
    }
    return error;
}

function digest(text) {
    return createHash('sha256').update(text).digest('hex');
}

function normalize(text) {
    return text.replaceAll('\r\n', '\n');
}

function applyEdits(original, edits, label) {
    let updated = original;
    for (const { from, to } of edits) {
        const context = normalize(from);
        const start = updated.indexOf(context);
        if (!context || start === -1 || start !== updated.lastIndexOf(context)) {
            throw patchError(`${label}: patch context must occur exactly once.`);
        }
        updated = updated.slice(0, start) + normalize(to) + updated.slice(start + context.length);
    }
    return updated;
}

function inspectFiles(roots, manifest, prepare) {
    const replacements = [];
    let alreadyPatched = 0;
    for (const [name, files] of Object.entries(manifest.patches)) {
        for (const [relative, patch] of Object.entries(files)) {
            if (!manifest.files[name]?.[relative] || !patch.origin || !patch.license) {
                throw patchError(`${name}/${relative}: the patch needs a base fingerprint, origin and license.`);
            }
        }
    }
    for (const [name, files] of Object.entries(manifest.files)) {
        for (const [relative, expected] of Object.entries(files)) {
            const label = `${name}/${relative}`;
            const file = path.resolve(roots[name], relative);
            let original;
            try {
                if (!file.startsWith(roots[name] + path.sep) || fs.realpathSync(file) !== file) {
                    throw new Error('expected a file within the resolved package');
                }
                original = fs.readFileSync(file, 'utf8');
            } catch (error) {
                throw patchError(`${label}: could not read required file (${error.message}).`, error);
            }
            const normalized = normalize(original);
            const actual = digest(normalized);
            const patch = manifest.patches[name]?.[relative];
            if (patch && actual === patch.sha256) {
                alreadyPatched++;
            } else if (actual !== expected) {
                throw patchError(`${label}: unexpected content (SHA-256 ${actual}). Reinstall the pinned packages.`);
            } else if (patch) {
                let updated;
                if (prepare) {
                    updated = applyEdits(normalized, patch.edits, label);
                    if (digest(updated) !== patch.sha256) {
                        throw patchError(`${label}: patch output does not match the manifest.`);
                    }
                    if (original.includes('\r\n') && !original.replaceAll('\r\n', '').includes('\n')) {
                        updated = updated.replaceAll('\n', '\r\n');
                    }
                }
                replacements.push({ file, original, updated });
            }
        }
    }
    if (alreadyPatched && replacements.length) {
        throw patchError('The engine patch set is partially installed. Reinstall dependencies from a clean tree.');
    }
    return replacements;
}

function assertUnlocked(lock) {
    if (fs.existsSync(lock)) {
        throw patchError(
            `An engine patch installation is active or was interrupted (${lock}). Reinstall if it has stopped.`,
        );
    }
}

/** Validate every tracked file and reject an absent or incomplete patch set. */
function checkEnginePatches(roots, manifest) {
    const lock = path.join(roots[MOCKUP], LOCK);
    assertUnlocked(lock);
    const replacements = inspectFiles(roots, manifest, false);
    assertUnlocked(lock);
    if (replacements.length) {
        throw patchError('The required engine patches are missing. Reinstall with npm install scripts enabled.');
    }
}

function replaceFile(file, content) {
    const temporary = `${file}.sit-${randomUUID()}.tmp`;
    try {
        const { mode } = fs.statSync(file);
        fs.writeFileSync(temporary, content, { flag: 'wx', mode });
        fs.renameSync(temporary, file);
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}

function acquirePatchLock(lock) {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
        try {
            fs.mkdirSync(lock);
            return;
        } catch (error) {
            if (error.code !== 'EEXIST' || Date.now() >= deadline) {
                throw patchError(
                    `Could not acquire the engine patch installation lock (${lock}): ${error.message}`,
                    error,
                );
            }
            Atomics.wait(lockWait, 0, 0, 50);
        }
    }
}

/**
 * Run after npm has finished and before engine code loads. A complete
 * installation needs no writes. Commit replacements under one lock and roll
 * back on failure. After a crash or failed rollback the lock remains and a
 * clean reinstall is required.
 */
function installEnginePatches(roots, manifest) {
    try {
        checkEnginePatches(roots, manifest);
        return;
    } catch (error) {
        if (!(error instanceof FrameworkError)) {
            throw error;
        }
    }

    const lock = path.join(roots[MOCKUP], LOCK);
    acquirePatchLock(lock);
    const committed = [];
    let rollbackFailed = false;
    try {
        const replacements = inspectFiles(roots, manifest, true);
        const loaded = replacements.find(({ file }) => require.cache[file]);
        if (loaded) {
            throw patchError(
                `${loaded.file} is already loaded. Start SIT in a fresh process before importing engine modules.`,
            );
        }
        for (const replacement of replacements) {
            replaceFile(replacement.file, replacement.updated);
            committed.push(replacement);
        }
    } catch (error) {
        const rollbackErrors = [];
        for (const { file, original } of committed.reverse()) {
            try {
                replaceFile(file, original);
            } catch (rollbackError) {
                rollbackErrors.push(rollbackError);
            }
        }
        rollbackFailed = rollbackErrors.length > 0;
        if (rollbackFailed) {
            throw patchError(
                `Engine patch rollback failed. Reinstall dependencies from a clean tree (${lock}).`,
                new AggregateError([error, ...rollbackErrors]),
            );
        }
        if (error instanceof FrameworkError) {
            throw error;
        }
        throw patchError(`Could not apply the engine patches: ${error.message}`, error);
    } finally {
        if (!rollbackFailed) {
            fs.rmdirSync(lock);
        }
    }
}

module.exports = { checkEnginePatches, installEnginePatches };
