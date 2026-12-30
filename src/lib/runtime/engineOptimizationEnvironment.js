'use strict';

const { optimizationEnvironment } = require('../config/optimizations');

/**
 * Serialize the engine switches for the mockup instance and its child roles.
 *
 * @param {import('../types').Optimizations} optimizations
 */
function engineOptimizationEnvironment(optimizations) {
    return Object.freeze(
        Object.fromEntries(
            Object.entries(optimizationEnvironment(optimizations)).filter(([name]) =>
                name.startsWith('SIT_OPT_ENGINE_'),
            ),
        ),
    );
}

module.exports = { engineOptimizationEnvironment };
