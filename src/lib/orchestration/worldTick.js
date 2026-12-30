'use strict';

const { performance } = require('node:perf_hooks');
const { STRUCTURE_CONTROLLER } = require('../../constants/screepsConstants');
const { readEventLog, readEventLogs, accumulateEvents } = require('../observers/eventLog');
const {
    collectMetrics,
    metricsFromObjects,
    sampleMetrics,
    collectBotMetrics,
    sampleBotMetrics,
} = require('../observers/metrics');
const { checkStopCondition } = require('../observers/predicate');
const { snapshotOwners, ownersFromObjects, mergeOwners } = require('../observers/ownership');
const { getRoomRcl, getControllerLevel } = require('./worldHelpers');

/** @typedef {import('../types').WorldReport} WorldReport */

/**
 * Advances the server by one tick and increments the tick counter.
 *
 * @param {import('@cool-andre/screeps-server-mockup').ScreepsServer} server
 * @param {WorldReport} report
 * @param {import('../types').TickTimings} [timings]
 */
async function doServerTick(server, report, timings) {
    const start = timings && performance.now();
    await server.tick();
    if (timings) {
        timings.serverMs = performance.now() - start;
    }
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
 * @param {import('../types').Optimizations} optimizations
 */
async function observeAllRooms(adapter, roomStatus, report, metricsConfig, tickNum, optimizations) {
    const roomNames = Object.keys(roomStatus);
    const sampleRooms = metricsConfig.rooms && metricsConfig.every > 0 && tickNum % metricsConfig.every === 0;
    let logs;
    if (optimizations.batchEventLogs && roomNames.length > 0) {
        try {
            logs = await readEventLogs(adapter, roomNames);
        } catch (e) {
            report.frameworkWarnings.push(`eventLogs tick ${tickNum}: ${e?.message ?? String(e)}`);
        }
    }
    async function observeLog(name, index) {
        try {
            const eventLog = logs ? logs[index] : await readEventLog(adapter, name);
            accumulateEvents(report, eventLog, tickNum);
            roomStatus[name].events += eventLog.length;
        } catch (e) {
            report.frameworkWarnings.push(`eventLog room ${name}: ${e?.message ?? String(e)}`);
        }
    }

    let objectsByRoom;
    if (optimizations.batchRoomObservations && roomNames.length > 0) {
        // Consume logs even if the shared object read fails and rejects the step.
        for (const [index, name] of roomNames.entries()) {
            await observeLog(name, index);
        }
        objectsByRoom = await adapter.readRoomObjects(roomNames, sampleRooms);
    }

    for (const [index, name] of roomNames.entries()) {
        const objects = objectsByRoom?.get(name);
        if (!objectsByRoom) {
            await observeLog(name, index);
        }

        // Owners snapshot
        try {
            const owners = objects ? ownersFromObjects(objects) : await snapshotOwners(adapter, name);
            mergeOwners(report, owners);
        } catch (e) {
            report.frameworkWarnings.push(`ownersSnapshot room ${name}: ${e.message ?? String(e)}`);
        }

        // Metrics sampling
        if (sampleRooms) {
            try {
                const metrics = objects ? metricsFromObjects(objects) : await collectMetrics(adapter, name);
                sampleMetrics(report.metrics, name, metrics, tickNum);
            } catch (e) {
                report.frameworkWarnings.push(`metrics room ${name} tick ${tickNum}: ${e.message ?? String(e)}`);
            }
        }

        // RCL tracking (updated each tick for availability after tick())
        try {
            report.finalRcl[name] = objects
                ? getControllerLevel(objects.find((object) => object.type === STRUCTURE_CONTROLLER))
                : await getRoomRcl(adapter, name);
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
 * and shared object read errors propagate to the caller. Individual
 * observation failures become report warnings.
 *
 * @param {Object} deps
 * @param {import('../runtime/storageAdapter').StorageAdapter} deps.adapter
 * @param {import('../types').MetricsOpts} deps.metricsConfig
 * @param {import('../types').EngineWatch} deps.engineWatch
 * @param {import('../types').InitializedWorld['dispatchEvents']} deps.dispatchEvents
 * @param {Pick<import('../types').WorldOpts,'onTick'|'events'|'until'>} deps.opts
 * @param {import('../types').Optimizations} deps.optimizations — resolved launch requests for tick observations
 * @param {() => import('../types').TickInterceptor|null} deps.resolveInterceptor
 * @param {() => Promise<WorldReport>} deps.finalize
 * @param {import('../types').TickTimingsObserver} [deps.onTickTimings]
 * @returns {(world: import('../types').WorldInstance) => Promise<boolean>} true to end this loop
 */
function createWorldTick({
    adapter,
    metricsConfig,
    engineWatch,
    dispatchEvents,
    opts,
    optimizations,
    resolveInterceptor,
    finalize,
    onTickTimings,
}) {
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

        const timings = onTickTimings ? {} : undefined;
        let start = timings && performance.now();
        // Ownership snapshot BEFORE tick — captures objects that may be destroyed
        for (const name of Object.keys(roomStatus)) {
            try {
                const owners = await snapshotOwners(adapter, name);
                mergeOwners(report, owners);
            } catch {
                // non-critical
            }
        }
        if (timings) {
            timings.observationsMs = performance.now() - start;
        }

        // An engine crash rejects with ENGINE_CRASH instead of hanging
        // server.tick() forever (signal-deaths are silent in the mockup).
        await engineWatch.race(doServerTick(server, report, timings));
        start = timings && performance.now();
        await observeAllRooms(adapter, roomStatus, report, metricsConfig, tickNum, optimizations);
        await observeAllBots(adapter, bots, report, metricsConfig, tickNum);
        if (timings) {
            timings.observationsMs += performance.now() - start;
        }

        // Events (declarative)
        await dispatchEvents(opts.events, tickNum, adapter);

        // onTick callback
        if (opts.onTick) {
            await opts.onTick(worldInstance, tickNum);
        }

        // ── Tick interceptor: after tick ─────────────────────────────────
        if (interceptor && interceptor.afterTick) {
            start = timings && performance.now();
            await interceptor.afterTick({
                tickNum,
                adapter,
                report,
                roomStatus,
                bots,
                server,
            });
            if (timings) {
                timings.afterTickMs = performance.now() - start;
            }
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
        start = timings && performance.now();
        try {
            await finalize();
        } catch (e) {
            report.frameworkWarnings.push(`finalizeReport tick ${tickNum}: ${e.message ?? String(e)}`);
        }
        if (timings) {
            timings.finalizeMs = performance.now() - start;
            onTickTimings(timings);
        }

        return shouldStop;
    };
}

module.exports = { createWorldTick, observeAllBots };
