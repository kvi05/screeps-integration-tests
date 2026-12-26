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
const { readEventLog, accumulateEvents } = require('../observers/eventLog');
const { collectMetrics, sampleMetrics, collectBotMetrics, sampleBotMetrics } = require('../observers/metrics');
const { checkStopCondition } = require('../observers/predicate');
const { snapshotOwners, mergeOwners } = require('../observers/ownership');
const { getRoomRcl } = require('./worldHelpers');
const { finalizeReport } = require('./finalize');
const { exportProfiles } = require('../runtime/profile');
const { getTickInterceptor } = require('./tickHooks');
const { trackWorldReport, freezeWorldReport } = require('./worldReports');

// ─── Framework defaults ──────────────────────────────────────────────────────────

/** @type {number} */
const DEFAULT_MAX_TICKS = 100;

/**
 * @typedef {import('../runtime/storageAdapter').StorageAdapter} StorageAdapter
 * @typedef {import('../types').WorldOpts} WorldOpts
 * @typedef {import('../types').WorldInstance} WorldInstance
 * @typedef {import('../types').WorldReport} WorldReport
 * @typedef {import('../types').RunFn} RunFn
 * @typedef {import('../types').TickFn} TickFn
 * @typedef {import('../types').DisposeFn} DisposeFn
 */

// ─── Helper functions ────────────────────────────────────────────────────────

/**
 * Determines the RCL of a room from its controller in `rooms.objects`.
 * Returns 0 if the room has no controller.
 *
 * @param {StorageAdapter} adapter
 * @param {string} roomName
 * @returns {Promise<number>}
 */
async function getRcl(adapter, roomName) {
    return getRoomRcl(adapter, roomName);
}

/**
 * Advances the server by one tick and increments the tick counter.
 *
 * @param {import('@cool-andre/screeps-server-mockup').ScreepsServer} server
 * @param {WorldReport} report
 */
async function doServerTick(server, report) {
    await server.tick();
    report.ticksRun++;
}

/**
 * Runs all per-room observations for a single tick: event log, owners
 * snapshot, metrics sampling, and RCL tracking.
 *
 * @param {import('../runtime/storageAdapter').StorageAdapter} adapter
 * @param {Object<string, import('../types').RoomStatus>} roomStatus
 * @param {WorldReport} report
 * @param {import('../types').MetricsOpts} metricsConfig
 * @param {number} tickNum
 */
async function observeAllRooms(adapter, roomStatus, report, metricsConfig, tickNum) {
    /** @type {string[]} */
    const roomNames = Object.keys(roomStatus);
    for (const name of roomNames) {
        try {
            const eventLog = await readEventLog(adapter, name);
            accumulateEvents(report, eventLog, tickNum);
            roomStatus[name].events += eventLog.length;
        } catch (e) {
            report.frameworkWarnings.push(`eventLog room ${name}: ${e.message ?? String(e)}`);
        }

        // Owners snapshot
        try {
            const owners = await snapshotOwners(adapter, name);
            mergeOwners(report, owners);
        } catch (e) {
            report.frameworkWarnings.push(`ownersSnapshot room ${name}: ${e.message ?? String(e)}`);
        }

        // Metrics sampling
        if (metricsConfig.rooms && metricsConfig.every > 0 && tickNum % metricsConfig.every === 0) {
            try {
                const metrics = await collectMetrics(adapter, name);
                sampleMetrics(report.metrics, name, metrics, tickNum);
            } catch (e) {
                report.frameworkWarnings.push(`metrics room ${name} tick ${tickNum}: ${e.message ?? String(e)}`);
            }
        }

        // RCL tracking (updated each tick for availability after tick())
        try {
            report.finalRcl[name] = await getRcl(adapter, name);
        } catch (e) {
            report.frameworkWarnings.push(`RCL room ${name}: ${e.message ?? String(e)}`);
        }

        roomStatus[name].ticks++;
    }
}

/**
 * Runs all per-bot observations for a single tick: bot metrics sampling.
 *
 * Bot metrics are opt-in (`metrics.bots: true`) and respect the same
 * `metrics.every` sampling interval as room metrics.
 *
 * @param {import('../runtime/storageAdapter').StorageAdapter} adapter
 * @param {Object<string, import('../types').Bot>} bots
 * @param {WorldReport} report
 * @param {import('../types').MetricsOpts} metricsConfig
 * @param {number} tickNum
 */
async function observeAllBots(adapter, bots, report, metricsConfig, tickNum) {
    if (!metricsConfig.bots || metricsConfig.every <= 0 || tickNum % metricsConfig.every !== 0) {
        return;
    }
    for (const [username, bot] of Object.entries(bots)) {
        try {
            const metrics = await collectBotMetrics(adapter, bot.id);
            if (metrics) {
                sampleBotMetrics(report.metrics, username, metrics, tickNum);
            }
        } catch (e) {
            report.frameworkWarnings.push(`metrics bot ${username} tick ${tickNum}: ${e.message ?? String(e)}`);
        }
    }
}

// ─── Main API ────────────────────────────────────────────────────────────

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
    return initializeWorld(opts, (state) => bindWorld(opts, state));
}

/**
 * @param {WorldOpts} opts
 * @param {import('../types').InitializedWorld} state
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
        startTime,
        registerEvent,
        dispatchEvents,
        helpers,
        release,
    },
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
    function _resolveInterceptor() {
        return opts.tickInterceptor || getTickInterceptor();
    }

    /**
     * One tick: collect event log / owners / metrics for each room,
     * execute declarative events, onTick callback, predicate check.
     *
     * Ownership snapshot is taken BEFORE server.tick() so that
     * objects destroyed during the tick still have their owner
     * in report.objectOwners (see ownership.js).
     *
     * @param {number} tickNum  — tick number (0-based); usually passed
     *   as `report.ticksRun` before increment so events/metrics
     *   reference the actual tick number.
     * @param {WorldInstance} worldInstance — needed for `opts.onTick` callback
     * @returns {Promise<boolean>} true if the test should stop
     */
    async function doTick(tickNum, worldInstance) {
        // ── Tick interceptor: before tick ────────────────────────────────
        // Extension point for tools (viewer, profiler, debugger).
        // Core never knows what the interceptor does.
        const interceptor = _resolveInterceptor();
        if (interceptor && interceptor.beforeTick) {
            const shouldStop = await interceptor.beforeTick({
                tickNum,
                adapter,
                report,
                roomStatus,
                bots,
                server,
            });
            if (shouldStop) return true;
        }

        // Ownership snapshot BEFORE tick — captures objects that may be destroyed
        for (const name of Object.keys(roomStatus)) {
            try {
                const owners = await snapshotOwners(adapter, name);
                mergeOwners(report, owners);
            } catch {
                // non-critical
            }
        }

        // An engine crash rejects with ENGINE_CRASH instead of hanging
        // server.tick() forever (signal-deaths are silent in the mockup).
        await engineWatch.race(doServerTick(server, report));
        await observeAllRooms(adapter, roomStatus, report, metricsConfig, tickNum);
        await observeAllBots(adapter, bots, report, metricsConfig, tickNum);

        // Events (declarative)
        await dispatchEvents(opts.events, tickNum, adapter);

        // onTick callback
        if (opts.onTick) {
            await opts.onTick(worldInstance, tickNum);
        }

        // ── Tick interceptor: after tick ─────────────────────────────────
        if (interceptor && interceptor.afterTick) {
            await interceptor.afterTick({
                tickNum,
                adapter,
                report,
                roomStatus,
                bots,
                server,
            });
        }

        // Predicate check
        const { shouldStop } = await checkStopCondition(
            opts,
            report,
            server,
            bots,
            worldInstance.readMemory,
            worldInstance.getEventLog,
        );

        // Keep world.report current after each tick
        // (finalMemory, wallClockMs, RCL, profileText, profileCallgrind)
        try {
            await finalizeReport(report, startTime, bots, adapter, roomStatus, resolvedBots, getBotMemory, getRcl);
        } catch (e) {
            report.frameworkWarnings.push(`finalizeReport tick ${tickNum}: ${e.message ?? String(e)}`);
        }

        return shouldStop;
    }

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
                    if (await doTick(report.ticksRun, world)) {
                        break;
                    }

                    // ── Tick interceptor: speed throttling ────────────────────
                    const interceptor = _resolveInterceptor();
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

        // Same guard as in doTick: an engine death must not hang the
        // profile-export tick.
        await engineWatch.race(exportProfiles(resolvedBots, world.writeMemory, server, report));
        const result = await finalizeReport(
            report,
            startTime,
            bots,
            adapter,
            roomStatus,
            resolvedBots,
            getBotMemory,
            getRcl,
        );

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
            if (await doTick(report.ticksRun, world)) {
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
    buildCanonicalRoom,
    // For unit tests
    observeAllBots,
    resolveDistDir,
    resolveCacheBase,
    resolveSnapshotsDir,
};
