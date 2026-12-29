'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs, HelpRequested, VersionRequested } = require('./cli');
const { OPTIMIZATION_ENV, LEGACY_OPTIMIZATIONS, resolveOptimizations } = require('./optimizations');
const { version: PACKAGE_VERSION } = require('../../../package.json');
const { safeRequire, safeReadFile, ConfigError, MissingFileError } = require('../errors');

/**
 * @file Configuration loader for `screeps-integration-tests`.
 *
 * Responsibility:
 *   Discover, load, and merge the `screeps-integration.config.js` file
 *   with built-in defaults, environment variables (`BOT_DIST_DIR`), and
 *   CLI arguments. The result is a normalised `FrameworkConfig` object
 *   with all relative paths resolved against the config file's directory
 *   (or `process.cwd()` if no config file is found).
 *
 * Resolution order (lowest to highest priority):
 *   1. Built-in defaults
 *   2. Config file (screeps-integration.config.{js,json,cjs,mjs})
 *   3. Environment variables (`BOT_DIST_DIR` → `distDir`; `SIT_MEMORY_FIXTURES_DIR`,
 *      `SIT_CACHE_DIR`, and `SIT_SNAPSHOTS_DIR` are read directly by library
 *      modules, not by this function)
 *   4. CLI flags (`--scenariosDir`, `--distDir`, …)
 *
 * @module lib/config
 */

/**
 * @typedef {Object} FrameworkConfig
 * @property {string} distDir           — Path to the bot's compiled `dist/` directory
 * @property {string} scenariosDir      — Directory containing `*.scenario.js` test files
 * @property {string} snapshotsDir      — Directory for saved world snapshots (`*.json`); used by viewer save/load and scenario launch
 * @property {string} memoryFixturesDir — Directory containing `*.memory.json` snapshot files
 * @property {string|null} roomFixturesDir — Directory containing user room fixture files (`*.room.js`)
 * @property {string} profilesDir       — Output directory for callgrind profiling data
 * @property {string} cacheDir          — Base directory for the mockup server cache
 * @property {number} cacheKeep         — Number of recent cache runs to keep during cleanup
 * @property {number} timeout           — Per-scenario timeout in milliseconds
 * @property {number} jobs              — Maximum number of parallel scenario workers
 * @property {string|null} buildCommand — Shell command to build the bot; runs from `process.cwd()` only when `--build` is passed (e.g. `npm run build`)
 * @property {string[]} require         — Module paths to pre-load before any scenario
 * @property {Object<string,string>} env — Environment variables passed to worker processes
 * @property {import('../types').Optimizations} optimizations — Resolved optimization requests for a launch
 * @property {boolean} [viewer]         — Start browser viewer UI (Scenario Manager). If --only is specified, auto-launches that scenario; otherwise opens the Scenario Manager screen.
 * @property {number|null} [viewerPort] — Fixed port for the viewer UI server; null = pick a free port automatically. Useful with the client dev server (SIT_VIEWER_PORT).
 * @property {Object} [viewerOptions]   — Fine-tuning for viewer mode:
 *   - {boolean} paused           — Start paused (default false)
 *   - {number}  speed            — Ticks per second; 1000 = ~max (default 1000)
 *   - {number}  keyframeInterval — Send full Memory snapshot every N ticks (default 100)
 *   - {number}  replayBuffer     — Max frames/memory-ticks retained in ring buffer (default 3000)
 */

/** @type {FrameworkConfig} */
const DEFAULTS = {
    distDir: './dist',
    scenariosDir: './scenarios',
    snapshotsDir: './snapshots',
    memoryFixturesDir: './fixtures',
    roomFixturesDir: null,
    profilesDir: './profiles',
    cacheDir: './.cache',
    cacheKeep: 5,
    timeout: 30 * 60 * 1000, // 30 minutes
    jobs: Math.min(4, os.cpus().length),
    buildCommand: null,
    require: [],
    env: {},
    optimizations: LEGACY_OPTIMIZATIONS,
    viewer: false,
    viewerPort: null,
    viewerOptions: {
        paused: false,
        speed: 1000,
        keyframeInterval: 100,
        replayBuffer: 3000,
    },
};

const CLI_SCHEMA = {
    title: 'screeps-integration-tests',
    usage: 'screeps-integration-tests [options]   # or: npx sit [options]\n  npx sit demo [--viewer]   Run the bundled smoke test and bot',
    options: {
        config: { type: 'string', group: 'General', description: 'Path to screeps-integration.config.js' },
        version: { type: 'bool', group: 'General', description: 'Print the framework version' },

        scenariosDir: { type: 'string', group: 'Paths', description: 'Scenarios directory (*.scenario.js)' },
        snapshotsDir: { type: 'string', group: 'Paths', description: 'Snapshots directory (saved world states)' },
        distDir: { type: 'string', group: 'Paths', description: 'Bot dist/ directory (compiled flat modules)' },
        memoryFixturesDir: {
            type: 'string',
            group: 'Paths',
            description: 'Memory fixtures directory (*.memory.json)',
        },
        roomFixturesDir: { type: 'string', group: 'Paths', description: 'Room fixtures directory (*.room.js)' },
        profilesDir: { type: 'string', group: 'Paths', description: 'Callgrind profiles output directory' },
        cacheDir: { type: 'string', group: 'Paths', description: 'Mockup server cache base directory' },

        only: { type: 'string', group: 'Run', description: 'Run only the specified scenario' },
        jobs: {
            type: 'int',
            group: 'Run',
            min: 1,
            description: 'Parallel scenario workers (default: min(4, CPU cores))',
        },
        bail: { type: 'bool', group: 'Run', description: 'Stop on first failure' },
        timeout: {
            type: 'int',
            group: 'Run',
            min: 1,
            description: 'Per-scenario timeout in ms (default: 1800000 = 30 min)',
        },
        build: { type: 'bool', group: 'Run', description: 'Run buildCommand from the config before scenarios' },
        profiling: { type: 'bool', group: 'Run', description: 'Enable profiling (callgrind output)' },

        viewer: {
            type: 'bool',
            group: 'Viewer',
            description: 'Start browser viewer UI (Scenario Manager). Use --only to auto-launch a scenario.',
        },
        viewerPort: {
            type: 'int',
            group: 'Viewer',
            min: 1,
            max: 65535,
            description: 'Fixed port for the viewer UI server (default: auto-pick a free port)',
        },
    },
};

const CONFIG_FILE_NAMES = [
    'screeps-integration.config.js',
    'screeps-integration.config.json',
    'screeps-integration.config.cjs',
    'screeps-integration.config.mjs',
];

/**
 * Searches for a config file (`screeps-integration.config.*`) in the given directory.
 *
 * @param {string} cwd - Directory to scan
 * @returns {string|null} Absolute path to the first matching config file, or null
 */
function findConfigFile(cwd) {
    for (const name of CONFIG_FILE_NAMES) {
        const candidate = path.join(cwd, name);
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return null;
}

/**
 * Loads a config file (JSON or CJS) and purges its require cache entry to allow
 * hot-reloading during development.
 *
 * Supports both plain objects and functions returning an object.
 *
 * @param {string} configPath - Absolute path to the config file
 * @returns {Partial<FrameworkConfig>}
 * @throws {MissingFileError|ConfigError|FrameworkError}
 */
function loadConfigFile(configPath) {
    const ext = path.extname(configPath).toLowerCase();
    if (ext === '.json') {
        let raw;
        try {
            raw = safeReadFile(configPath, 'MISSING_CONFIG');
        } catch (e) {
            // Re-throw MissingFileError as-is; wrap other FS errors
            if (e instanceof MissingFileError) {
                throw e;
            }
            throw new ConfigError('MISSING_CONFIG', configPath, {
                title: `Cannot read config file: ${configPath}`,
                why: 'The config file exists but could not be read (permissions or I/O error).',
            });
        }
        try {
            return JSON.parse(raw);
        } catch {
            throw new ConfigError('INVALID_CONFIG', configPath, {
                title: `Invalid JSON in config file: ${configPath}`,
                why: 'The config file contains malformed JSON.',
                how: 'Validate the JSON syntax (trailing commas, unquoted keys, etc.).',
            });
        }
    }

    // CJS / MJS — purge cache, then require with friendly error wrapping
    try {
        delete require.cache[require.resolve(configPath)];
    } catch {
        // File not resolvable — let safeRequire produce the friendly error
    }
    let raw;
    try {
        raw = safeRequire(configPath, 'MISSING_CONFIG');
    } catch (e) {
        if (e instanceof MissingFileError) {
            throw e;
        }
        // Syntax error or other runtime error in the config file
        throw new ConfigError('CONFIG_SYNTAX_ERROR', configPath, {
            title: e.message,
            why: 'The config file exists but could not be loaded. Check for JavaScript syntax errors.',
        });
    }
    const cfg = typeof raw === 'function' ? raw() : raw;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
        throw new ConfigError('INVALID_CONFIG', configPath);
    }
    return cfg;
}

/**
 * Resolves all relative path properties in the config against a base directory.
 *
 * Affected keys: `distDir`, `scenariosDir`, `memoryFixturesDir`, `roomFixturesDir`,
 * `profilesDir`, `cacheDir`.  If a value is already absolute or null it is left untouched.
 *
 * @param {FrameworkConfig} cfg
 * @param {string} configDir - Base directory (usually the config file's directory or cwd)
 * @returns {FrameworkConfig}
 */
function resolvePaths(cfg, configDir) {
    const pathKeys = [
        'distDir',
        'scenariosDir',
        'snapshotsDir',
        'memoryFixturesDir',
        'roomFixturesDir',
        'profilesDir',
        'cacheDir',
    ];
    for (const key of pathKeys) {
        const value = cfg[key];
        if (value !== null && typeof value === 'string') {
            cfg[key] = path.resolve(configDir, value);
        }
    }
    return cfg;
}

/**
 * Merges built-in defaults, config file, environment variables, CLI args, and
 * explicit overrides into a single `FrameworkConfig`.  Relative paths are
 * resolved against the config file's directory (or `cwd` if no config file exists).
 *
 * Resolution order (lowest to highest priority):
 *   1. Built-in `DEFAULTS`
 *   2. Config file (`screeps-integration.config.js`)
 *   3. Environment variables (`BOT_DIST_DIR` → `distDir`)
 *   4. CLI arguments (`--scenariosDir`, …)
 *   5. Explicit `overrides` map (for unit testing)
 *
 * @param {string[]} [argv] - CLI args (e.g. `process.argv.slice(2)`)
 * @param {string} [cwd] - Working directory (default `process.cwd()`)
 * @param {Partial<Omit<FrameworkConfig, 'optimizations'>> & {optimizations?: Partial<import('../types').Optimizations>}} [overrides]
 * @returns {{ config: FrameworkConfig, configPath: string|null }}
 * @throws {HelpRequested} When `--help` is present in argv
 * @throws {VersionRequested} When `--version` is present in argv
 * @throws {MissingFileError} When `--config` points to a non-existent file
 * @throws {ConfigError} When CLI args are invalid, config file has syntax errors, or config is malformed
 * @throws {FrameworkError} When config loading fails for other reasons
 */
function resolveConfig(argv = process.argv.slice(2), cwd = process.cwd(), overrides = {}) {
    /** @type {FrameworkConfig} */
    // viewerOptions is a nested object — clone it so callers can't mutate the
    // shared DEFAULTS reference (shallow spread would share it).
    const cfg = { ...DEFAULTS, viewerOptions: { ...DEFAULTS.viewerOptions } };

    // The demo must work even inside a project with an unrelated config or bot.
    const demo = argv[0] === 'demo';
    let cliOptions;
    try {
        ({ options: cliOptions } = parseArgs(CLI_SCHEMA, demo ? argv.slice(1) : argv));
        if (demo) {
            for (const key of ['config', 'only', 'scenariosDir', 'distDir', 'build']) {
                if (cliOptions[key] !== undefined) {
                    throw new Error(`The bundled demo cannot be combined with --${key}.`);
                }
            }
        }
    } catch (err) {
        if (err instanceof HelpRequested) {
            throw new HelpRequested(
                err.helpText +
                    '\nOptimization environment variables (0 or 1, default 0):\n' +
                    Object.values(OPTIMIZATION_ENV)
                        .map((name) => `  ${name}`)
                        .join('\n'),
            );
        }
        if (err instanceof VersionRequested) {
            throw err;
        }
        throw new ConfigError('CLI_PARSE_ERROR', null, {
            title: 'CLI parse error',
            why: err.message,
        });
    }

    const configPath = demo ? null : cliOptions.config ? path.resolve(cwd, cliOptions.config) : findConfigFile(cwd);
    const configDir = configPath ? path.dirname(configPath) : cwd;

    if (configPath) {
        const fileCfg = loadConfigFile(configPath);
        // Shallow-merge viewerOptions so users can override individual keys
        // without repeating all defaults.
        // Must save defaults BEFORE Object.assign — otherwise cfg.viewerOptions
        // becomes the file object (same reference) and the spread below
        // merges the file object with itself, losing defaults.
        const fileViewerOpts = fileCfg.viewerOptions;
        const defaultViewerOpts = cfg.viewerOptions;
        Object.assign(cfg, fileCfg);
        if (fileViewerOpts && defaultViewerOpts) {
            cfg.viewerOptions = { ...defaultViewerOpts, ...fileViewerOpts };
        }
    }

    // 2. env (backward compatibility with BOT_DIST_DIR)
    if (demo) {
        const examples = path.resolve(__dirname, '../../../examples');
        cfg.distDir = path.join(examples, 'mock-bot', 'dist');
        cfg.scenariosDir = path.join(examples, 'scenarios');
        cfg.memoryFixturesDir = path.join(examples, 'fixtures');
        cfg.cacheDir = './.cache/sit-demo';
        cfg.only = 'smoke-empty';
        cfg.jobs = 1;
    } else if (process.env.BOT_DIST_DIR) {
        cfg.distDir = process.env.BOT_DIST_DIR;
    }

    // 3. CLI
    for (const [key, value] of Object.entries(cliOptions)) {
        if (value !== undefined && key !== 'config') {
            cfg[key] = value;
        }
    }

    // 4. explicit overrides (for unit tests and self-test mode)
    const { optimizations: optimizationOverrides, ...restOverrides } = overrides;
    Object.assign(cfg, restOverrides);
    const optimizationEnv = Object.fromEntries(
        Object.values(OPTIMIZATION_ENV).map((name) => [name, process.env[name] ?? cfg.env?.[name]]),
    );
    const configuredOptimizations = resolveOptimizations(cfg.optimizations, {});
    cfg.optimizations = resolveOptimizations(optimizationOverrides, optimizationEnv, configuredOptimizations);

    // Fail loud, fail early: the CLI path validates --viewerPort (int, min/max),
    // but config-file and override values reach this point unchecked. A bad
    // value would otherwise surface as a cryptic server.listen() error deep in
    // the viewer startup.
    const viewerPort = cfg.viewerPort;
    if (viewerPort !== null && viewerPort !== undefined) {
        if (!Number.isInteger(viewerPort) || viewerPort < 1 || viewerPort > 65535) {
            throw new ConfigError('INVALID_VIEWER_PORT', configPath);
        }
    }

    return {
        config: resolvePaths(cfg, configDir),
        configPath,
    };
}

/**
 * Prints the CLI help text (generated from `CLI_SCHEMA`) and exits the process.
 *
 * @returns {never}
 */
function printHelpAndExit() {
    try {
        resolveConfig(['--help']);
    } catch (err) {
        if (err instanceof HelpRequested) {
            console.log(err.helpText);
            process.exit(0);
        }
    }
    process.exit(0);
}

/**
 * Prints the framework version (from package.json) and exits the process.
 *
 * @returns {never}
 */
function printVersionAndExit() {
    console.log(`v${PACKAGE_VERSION}`);
    process.exit(0);
}

module.exports = {
    DEFAULTS,
    CLI_SCHEMA,
    resolveConfig,
    printHelpAndExit,
    printVersionAndExit,
};
