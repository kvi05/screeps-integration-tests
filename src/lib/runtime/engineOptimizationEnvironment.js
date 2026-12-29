'use strict';

const { optimizationEnvironment } = require('../config/optimizations');

/**
 * Bind the requested engine switches to one mockup server's child launcher.
 * Mockup supplies separate environments for storage, runner and processor.
 * Its restarts go through the same instance method. Retain the role-specific
 * values and the original launcher result (including rejections).
 *
 * @param {import('@cool-andre/screeps-server-mockup').ScreepsServer} server
 * @param {import('../types').Optimizations} optimizations
 */
function bindEngineOptimizationEnvironment(server, optimizations) {
    const flags = Object.fromEntries(
        Object.entries(optimizationEnvironment(optimizations)).filter(([name]) => name.startsWith('SIT_OPT_ENGINE_')),
    );
    const startProcess = server.startProcess.bind(server);
    server.startProcess = (name, entry, env) => startProcess(name, entry, { ...env, ...flags });
}

module.exports = { bindEngineOptimizationEnvironment };
