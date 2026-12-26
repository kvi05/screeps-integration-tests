'use strict';

const { readEventLog, accumulateEvents } = require('../observers/eventLog');
const { collectMetrics, sampleMetrics, collectBotMetrics, sampleBotMetrics } = require('../observers/metrics');
const { checkStopCondition } = require('../observers/predicate');
const { snapshotOwners, mergeOwners } = require('../observers/ownership');
const { getRoomRcl } = require('./worldHelpers');

/** @typedef {import('../types').WorldReport} WorldReport */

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
            report.finalRcl[name] = await getRoomRcl(adapter, name);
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
 * Bind a single step to one world's observers and callbacks. The caller
 * controls iteration, delay and final profile export. Hook and server errors
 * propagate to the caller. Observation failures become report warnings.
 *
 * @param {Object} deps
 * @param {import('../runtime/storageAdapter').StorageAdapter} deps.adapter
 * @param {import('../types').MetricsOpts} deps.metricsConfig
 * @param {import('../types').EngineWatch} deps.engineWatch
 * @param {import('../types').InitializedWorld['dispatchEvents']} deps.dispatchEvents
 * @param {Pick<import('../types').WorldOpts,'onTick'|'events'|'until'>} deps.opts
 * @param {() => import('../types').TickInterceptor|null} deps.resolveInterceptor
 * @param {() => Promise<WorldReport>} deps.finalize
 * @returns {(world: import('../types').WorldInstance) => Promise<boolean>} true to end this loop
 */
function createWorldTick({ adapter, metricsConfig, engineWatch, dispatchEvents, opts, resolveInterceptor, finalize }) {
    return async function doTick(worldInstance) {
        const { server, report, bots, rooms: roomStatus } = worldInstance;
        // Events and samples use the pre-increment tick, including after restore.
        const tickNum = report.ticksRun;
        // ── Tick interceptor: before tick ────────────────────────────────
        // Extension point for tools (viewer, profiler, debugger).
        // Core never knows what the interceptor does.
        const interceptor = resolveInterceptor();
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
            await finalize();
        } catch (e) {
            report.frameworkWarnings.push(`finalizeReport tick ${tickNum}: ${e.message ?? String(e)}`);
        }

        return shouldStop;
    };
}

module.exports = { createWorldTick, observeAllBots };
