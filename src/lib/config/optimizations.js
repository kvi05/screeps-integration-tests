'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { ConfigError } = require('../errors');

const OPTIMIZATION_ENV = Object.freeze({
    batchEventLogs: 'SIT_OPT_BATCH_EVENT_LOGS',
    batchRoomObservations: 'SIT_OPT_BATCH_ROOM_OBSERVATIONS',
    viewerSharedObjectRead: 'SIT_OPT_VIEWER_SHARED_OBJECT_READ',
    viewerSingleSseSerialization: 'SIT_OPT_VIEWER_SINGLE_SSE_SERIALIZATION',
    engineCodeCache: 'SIT_OPT_ENGINE_CODE_CACHE',
    engineRpcV8: 'SIT_OPT_ENGINE_RPC_V8',
    engineInProcess: 'SIT_OPT_ENGINE_IN_PROCESS',
    engineRoomGuard: 'SIT_OPT_ENGINE_ROOM_GUARD',
    engineResetActiveRooms: 'SIT_OPT_ENGINE_RESET_ACTIVE_ROOMS',
});

const entries = Object.entries(OPTIMIZATION_ENV);
const LEGACY_OPTIMIZATIONS = Object.freeze(Object.fromEntries(entries.map(([key]) => [key, false])));
const optimizationEnvNames = new Set(Object.values(OPTIMIZATION_ENV));

/** @type {AsyncLocalStorage<import('../types').Optimizations>} */
const runOptimizations = new AsyncLocalStorage();

/**
 * Overlay explicit booleans and environment strings on a resolved base.
 * The first defined value for each flag wins. Invalid values throw ConfigError.
 *
 * @param {Partial<import('../types').Optimizations>} [options]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {import('../types').Optimizations} [base]
 * @returns {import('../types').Optimizations}
 */
function resolveOptimizations(options = {}, env = process.env, base = LEGACY_OPTIMIZATIONS) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
        throw new ConfigError('INVALID_OPTIMIZATION', null, { title: 'optimizations must be an object of booleans' });
    }
    for (const [key, value] of Object.entries(options)) {
        if (!Object.hasOwn(OPTIMIZATION_ENV, key)) {
            throw new ConfigError('INVALID_OPTIMIZATION', null, { title: `Unknown optimization: ${key}` });
        }
        if (typeof value !== 'boolean') {
            throw new ConfigError('INVALID_OPTIMIZATION', null, { title: `optimizations.${key} must be a boolean` });
        }
    }

    return Object.freeze(
        Object.fromEntries(
            entries.map(([key, name]) => {
                if (Object.hasOwn(options, key)) return [key, options[key]];
                const value = env[name];
                if (value === undefined) return [key, base[key]];
                if (value !== '0' && value !== '1') {
                    throw new ConfigError('INVALID_OPTIMIZATION', null, { title: `${name} must be 0 or 1` });
                }
                return [key, value === '1'];
            }),
        ),
    );
}

/**
 * Provide the resolved launch settings for scenario code that builds its own world options.
 * The scope follows async work started by the callback and needs no manual cleanup.
 *
 * @template T
 * @param {import('../types').Optimizations} optimizations
 * @param {() => T} run
 * @returns {T}
 */
function withRunOptimizations(optimizations, run) {
    return runOptimizations.run(optimizations, run);
}

/**
 * Resolve a world or standalone runtime's own overrides. Inside a scenario run
 * use the resolved launch settings as the base and outside it read the environment.
 *
 * @param {Partial<import('../types').Optimizations>} [options]
 * @returns {import('../types').Optimizations}
 */
function resolveRuntimeOptimizations(options) {
    const launch = runOptimizations.getStore();
    if (launch && (options === undefined || options === launch)) return launch;
    return launch ? resolveOptimizations(options, {}, launch) : resolveOptimizations(options);
}

/**
 * Serialize already-resolved requests for an environment passed to a child.
 *
 * @param {import('../types').Optimizations} optimizations
 * @returns {Record<string, '0'|'1'>}
 */
function optimizationEnvironment(optimizations) {
    return Object.fromEntries(entries.map(([key, name]) => [name, optimizations[key] ? '1' : '0']));
}

/**
 * @param {string} name
 * @returns {boolean}
 */
function isOptimizationEnvironmentVariable(name) {
    return optimizationEnvNames.has(process.platform === 'win32' ? name.toUpperCase() : name);
}

module.exports = {
    OPTIMIZATION_ENV,
    LEGACY_OPTIMIZATIONS,
    resolveOptimizations,
    withRunOptimizations,
    resolveRuntimeOptimizations,
    optimizationEnvironment,
    isOptimizationEnvironmentVariable,
};
