'use strict';

/**
 * `createWorld` — the main entry point: builds the server, materialises rooms,
 * runs ticks, and produces the final report.
 */

const {
    initializeWorld,
    buildCanonicalRoom,
    resolveDistDir,
    resolveCacheBase,
    resolveSnapshotsDir,
} = require('./initializeWorld');
const { getBotMemory } = require('../builders/memory');
const { createWorldTick } = require('./worldTick');
const { getRoomRcl } = require('./worldHelpers');
const { finalizeReport } = require('./finalize');
const { exportProfiles } = require('../runtime/profile');
const { getTickInterceptor } = require('./tickHooks');
const { trackWorldReport, freezeWorldReport } = require('./worldReports');

// ─── Framework defaults ──────────────────────────────────────────────────────────

/** @type {number} */
const DEFAULT_MAX_TICKS = 100;

/**
 * @typedef {import('../types').WorldOpts} WorldOpts
 * @typedef {import('../types').WorldInstance} WorldInstance
 * @typedef {import('../types').RunFn} RunFn
 * @typedef {import('../types').TickFn} TickFn
 * @typedef {import('../types').DisposeFn} DisposeFn
 */

/**
 * Main API: creates a multi-room world with any number of bots.
 *
 * Pipeline:
 * 1. prepareServer: ScreepsServer + N rooms + terrain, no objects
 * 2. addBots: create users, code, memory, console subscription
 * 3. materializeRoom for each room (including controller, spawn, etc.)
 * 4. server.start() — start the game engine
 * 5. initializeBots: setBotMemory per bot (resolved `memory` + `memoryOverrides`) + console capture
 *
 * Snapshot mode (`opts.snapshot` — file path or object): room/bot specs are
 * built from `snapshot.meta` (unless `opts.rooms`/`opts.bots` are given
 * explicitly), and after step 5 the world state is overwritten from the
 * snapshot via `restoreState`: objects, terrain, flags, gameTime, Memory,
 * and room activation. Bot ownership is remapped from the snapshot's old
 * user ids to the freshly created bots' ids. `report.ticksRun` starts at
 * `snapshot.env.gameTime`, so `run()` continues ticking from that point.
 *
 * @param {WorldOpts} opts
 * @returns {Promise<WorldInstance>}
 */
async function createWorld(opts) {
    return createWorldWithTimings(opts);
}

/**
 * Internal entry point for the development benchmark.
 * @param {WorldOpts} opts
 * @param {import('../types').TickTimingsObserver} [onTickTimings]
 * @returns {Promise<WorldInstance>}
 */
async function createWorldWithTimings(opts, onTickTimings) {
    return initializeWorld(opts, (state) => bindWorld(opts, state, onTickTimings));
}

/**
 * @param {WorldOpts} opts
 * @param {import('../types').InitializedWorld} state
 * @param {import('../types').TickTimingsObserver} [onTickTimings]
 * @returns {WorldInstance}
 */
function bindWorld(
    opts,
    {
        server,
        adapter,
        engineWatch,
        bots,
        resolvedBots,
        report,
        roomStatus,
        metricsConfig,
        optimizations,
        startTime,
        registerEvent,
        dispatchEvents,
        helpers,
        release,
    },
    onTickTimings,
) {
    // ─── Main loop ────────────────────────────────────────────────

    /**
     * Resolves the active tick interceptor from the two possible sources:
     * explicit `opts.tickInterceptor` (preferred) or the module-level
     * singleton set by `runScenario.js` via `setTickInterceptor()`.
     *
     * Single source of truth — called from both `doTick` and `run()`.
     *
     * @returns {import('../types').TickInterceptor|null}
     */
    function resolveInterceptor() {
        return opts.tickInterceptor || getTickInterceptor();
    }

    const finalize = () =>
        finalizeReport(report, startTime, bots, adapter, roomStatus, resolvedBots, getBotMemory, getRoomRcl);
    const doTick = createWorldTick({
        adapter,
        metricsConfig,
        engineWatch,
        dispatchEvents,
        opts,
        optimizations,
        resolveInterceptor,
        finalize,
        onTickTimings,
    });

    /**
     * Main run: executes ticks until the scenario ends.
     *
     * Respects the global `maxTicks` limit and ticks already done (via `report.ticksRun`).
     * If the scenario is already stopped (`report.stopReason` or `report.ticksRun >= maxTicks`),
     * no extra ticks are made.
     *
     * Per-tick report update (finalMemory, wallClockMs, RCL) happens inside
     * `doTick`. After the loop, `exportProfiles` runs a technical tick to
     * collect profiler output, then `finalizeReport` captures the final
     * snapshot (including __profileText / __profileCallgrind).
     *
     * Guarantees profile export even after an exception mid-scenario:
     * catches the error, runs the profiler finalization tick and
     * finalize(), then re-throws the original exception.
     *
     * @type {RunFn}
     */
    async function run() {
        let runError;
        try {
            const maxTicks = (opts.until && opts.until.maxTicks) || opts.ticks || DEFAULT_MAX_TICKS;

            // Don't tick if the scenario is already stopped
            if (!report.stopReason) {
                while (report.ticksRun < maxTicks) {
                    if (await doTick(world)) {
                        break;
                    }

                    // ── Tick interceptor: speed throttling ────────────────────
                    const interceptor = resolveInterceptor();
                    if (interceptor && interceptor.getTickDelay) {
                        const delayMs = interceptor.getTickDelay();
                        if (delayMs > 0) {
                            await new Promise((resolve) => setTimeout(resolve, delayMs));
                        }
                    }
                }
            }
        } catch (e) {
            runError = e;
        }

        let result;
        try {
            // Same guard as in doTick: an engine death must not hang the
            // profile-export tick.
            await engineWatch.race(exportProfiles(resolvedBots, world.writeMemory, server, report));
            result = await finalize();
        } catch (error) {
            throw runError ?? error;
        }

        if (runError) {
            throw runError;
        }
        return result;
    }

    /**
     * Executes N server ticks.
     *
     * Respects `until.maxTicks` on entry — if the limit is already reached,
     * no ticks are performed. After each tick checks `until`
     * (predicate/signal/maxTicks) and stops early.
     * Does not check the global stop state (`report.stopReason`).
     *
     * @type {TickFn}
     */
    async function tick(n = 1) {
        // until.maxTicks already reached — no extra ticks
        if (opts.until && opts.until.maxTicks !== undefined && report.ticksRun >= opts.until.maxTicks) {
            return;
        }

        for (let i = 0; i < n; i++) {
            if (await doTick(world)) {
                break;
            }
        }
    }

    /**
     * Stops the server and releases resources.
     * @type {DisposeFn}
     */
    async function dispose() {
        try {
            await release();
        } finally {
            // Freeze this world's contribution to the cross-world registry:
            // snapshot the final ticksRun and release the report, so disposed
            // worlds do not accumulate in long-lived processes.
            freezeWorldReport(report);
        }
    }

    // ─── Return API ──────────────────────────────────────────────────────
    /** @type {WorldInstance} */
    const world = {
        run,
        tick,
        registerEvent,
        report,
        server,
        bots,
        rooms: roomStatus,
        dispose,
        ...helpers,
    };

    // Only fully constructed worlds contribute to scenario totals.
    trackWorldReport(report);
    return world;
}

module.exports = {
    createWorld,
    createWorldWithTimings,
    buildCanonicalRoom,
    resolveDistDir,
    resolveCacheBase,
    resolveSnapshotsDir,
};
