'use strict';

const { randomUUID } = require('node:crypto');
const { readSnapshot } = require('./readSnapshot');
const path = require('path');
const { prepareServer, addBots } = require('../runtime/runtime');
const { materializeRoom } = require('../builders');
const {
    setBotMemory,
    resolveInitialMemoryByBot,
    resolveMemoryFixturesDir,
    hasMemoryFixture,
    collectMemoryFixtureNames,
} = require('../builders/memory');
const { loadRoomFixture, applyRoomOverrides, ROOM_FIXTURES } = require('../fixtures/roomFixture');
const { MetricsReport } = require('../assertions/metricsReport');
const {
    createConsoleCapture,
    classifyConsoleLine,
    DEFAULT_LOG_LEVEL,
    DEFAULT_MAX_CONSOLE_LINES,
} = require('../runtime/console');
const { createEventRegistry, registerDefaultEvents } = require('./events');
const { createWorldHelpers } = require('./worldHelpers');
const { resolveDefaultUserId } = require('./resolveDefaults');
const { applyTerrainSpec, getTerrainMatrixClass } = require('../runtime/terrain');
const { INVADER_USER_ID, SOURCE_KEEPER_USER_ID } = require('../../constants/screepsConstants');
const { FixtureError, BotError, FrameworkError } = require('../errors');

/**
 * @typedef {import('../types').WorldReport} WorldReport
 * @typedef {import('../types').RoomSpecInput} RoomSpecInput
 * @typedef {import('../types').RoomSpecCanonical} RoomSpecCanonical
 * @typedef {import('../types').RoomFixtureSpec} RoomFixtureSpec
 */

function resolveDistDir(opts) {
    return opts.distDir || process.env.BOT_DIST_DIR || path.resolve(process.cwd(), 'dist');
}

function resolveCacheBase(opts) {
    return opts.cacheDir || process.env.SIT_CACHE_DIR || path.resolve(process.cwd(), '.cache');
}

function resolveSnapshotsDir(opts) {
    return opts.snapshotsDir || process.env.SIT_SNAPSHOTS_DIR || path.resolve(process.cwd(), 'snapshots');
}

/**
 * Creates an empty {@link WorldReport} with default values.
 *
 * @returns {WorldReport}
 */
function createEmptyReport() {
    return {
        ticksRun: 0,
        finalRcl: {},
        errors: [],
        warnings: [],
        logs: [],
        finalMemory: {},
        profileText: {},
        profileCallgrind: {},
        wallClockMs: 0,
        events: [],
        metrics: new MetricsReport(),
        objectOwners: {},
        frameworkWarnings: [],
        stopReason: null,
    };
}

/**
 * Materialises all rooms from input specs into the DB.
 *
 * Iterates over `roomInputs`, calls `buildCanonicalRoom` to resolve
 * fixtures/overrides, then `materializeRoom` to write to the DB.
 *
 * @param {import('../types').RoomSpecInput[]} roomInputs
 * @param {import('../runtime/storageAdapter').StorageAdapter} adapter
 * @param {string} [defaultBotUserId] — _id of the first bot for default structure ownership
 * @param {Object<string, string>} [roomToBotUserId] — per-room bot user id lookup
 * @returns {Promise<Object<string, import('../types').RoomStatus>>}
 */
async function materializeRooms(roomInputs, adapter, defaultBotUserId, roomToBotUserId) {
    /** @type {Object<string, import('../types').RoomStatus>} */
    const roomStatus = {};
    for (const roomInput of roomInputs) {
        const name = roomInput.name;
        const canonical = await buildCanonicalRoom(roomInput, name, defaultBotUserId, roomToBotUserId);
        const ids = await materializeRoom(adapter, canonical);

        // Apply custom terrain if specified
        if (canonical.terrain) {
            try {
                const TerrainMatrix = getTerrainMatrixClass();
                let terrainMatrix;
                try {
                    terrainMatrix = await adapter.world.getTerrain(name);
                } catch {
                    terrainMatrix = new TerrainMatrix();
                }
                applyTerrainSpec(terrainMatrix, canonical.terrain);
                await adapter.world.setTerrain(name, terrainMatrix);
            } catch (e) {
                throw new Error(`Failed to apply custom terrain to room '${name}': ${e.message ?? String(e)}`);
            }
        }

        roomStatus[name] = {
            name,
            canonical,
            ids,
            ticks: 0,
            events: 0,
        };
    }
    return roomStatus;
}

/**
 * Initialises bots: sets initial memory and attaches console capture.
 *
 * Called after `server.start()` so that console events can be received.
 *
 * @param {Object<string, import('../types').Bot>} bots
 * @param {Object<string, import('../types').ResolvedBotSpec>} resolvedBots
 * @param {import('../runtime/storageAdapter').StorageAdapter} adapter
 * @param {Object} opts — WorldOpts (uses `.memory`, `.memoryOverrides`)
 * @param {import('../types').WorldReport} report
 * @param {string} globalLogLevel
 * @param {number} maxConsoleLines
 * @param {Function[]} cleanups — register each listener as soon as it is attached
 */
async function initializeBots(bots, resolvedBots, adapter, opts, report, globalLogLevel, maxConsoleLines, cleanups) {
    const initialMemoryByBot = resolveInitialMemoryByBot(Object.keys(bots), opts.memory, opts.memoryOverrides);
    for (const [username, bot] of Object.entries(bots)) {
        const botSpec = resolvedBots[username];
        const effectiveLogLevel = botSpec?.logLevel ?? globalLogLevel;

        const initialMemory = initialMemoryByBot[username];
        if (initialMemory) {
            await setBotMemory(adapter, bot.id, initialMemory);
        }

        const { handler } = createConsoleCapture({ report, logLevel: effectiveLogLevel, maxConsoleLines });
        // Wrap handler to also store structured console entries for the viewer.
        // Classification is shared with createConsoleCapture (classifyConsoleLine)
        // so viewer severity tags match report.errors/report.warnings — including
        // unprefixed engine errors ("TypeError: ...") that the UI Error/Warn
        // tabs rely on.
        const capture = (logs) => {
            // Store structured entries for viewer snapshot (with tick placeholder — filled in doTick)
            const tickNum = report.ticksRun; // Current tick (pre-increment in doTick)
            for (const line of logs) {
                const { level, message } = classifyConsoleLine(line);
                // Store structured entry on report for snapshot
                if (!report._consoleEntries) report._consoleEntries = [];
                report._consoleEntries.push({ level, message, bot: username, tick: tickNum });
            }
            // Also call original handler for errors/warnings/logs arrays
            handler(logs);
        };
        bot.on('console', capture);
        cleanups.push(() => bot.off('console', capture));
    }
}

/**
 * Own resources from prepareServer until the synchronous world factory returns.
 * Roll back in reverse order on failure, preserving the original exception.
 *
 * @param {import('../types').WorldOpts} opts
 * @param {(state: import('../types').InitializedWorld) => import('../types').WorldInstance} bindWorld
 *   Bind methods to the prepared state. The returned world's dispose owns release.
 * @returns {Promise<import('../types').WorldInstance>}
 */
async function initializeWorld(opts, bindWorld) {
    // ── Snapshot mode: build room/bot specs from snapshot.meta ─────────
    // Must happen BEFORE the EMPTY_ROOMS check so we don't reject
    // snapshot entries that start with no explicit rooms.
    let snapshot;
    if (opts.snapshot) {
        opts = { ...opts };
        snapshot = readSnapshot(
            typeof opts.snapshot === 'string' ? path.resolve(resolveSnapshotsDir(opts), opts.snapshot) : opts.snapshot,
        );

        // Build room specs from meta — just room names; terrain will be
        // overwritten by restoreState anyway
        if (!opts.rooms) {
            opts.rooms = (snapshot.meta.rooms || []).map((name) => ({ name }));
        }

        // Build bot specs from meta — usernames + botConfig opts
        if (!opts.bots) {
            opts.bots = (snapshot.meta.bots || []).map((username) => {
                const cfg = snapshot.meta.botConfig?.[username] || {};
                return { username, ...cfg.opts };
            });
        }
    }

    if (!opts.rooms || opts.rooms.length === 0) {
        throw new FrameworkError('EMPTY_ROOMS');
    }

    // Validate bots spec — catch old 'room' (singular) rename to 'rooms'
    if (opts.bots) {
        for (const botSpec of opts.bots) {
            if (botSpec.room !== undefined) {
                const hint = typeof botSpec.room === 'string' ? `rooms: ["${botSpec.room}"]` : 'rooms: <value>';
                throw new BotError('INVALID_BOTSPEC_FIELD', `bots[].room → ${hint}`, {
                    title: `Invalid BotSpec field "room" for bot "${botSpec.username}"`,
                    why: 'The field has been renamed from "room" (singular) to "rooms" (plural) to support multi-room bots.',
                    how: `Replace \`room: ...\` with \`${hint}\`.`,
                });
            }
        }
    }

    // Validate memory fixtures referenced in `opts.memory` — fail early
    const memoryFixtureNames = collectMemoryFixtureNames(opts.memory);
    for (const fixtureName of memoryFixtureNames) {
        if (!hasMemoryFixture(fixtureName)) {
            const fixturesDir = resolveMemoryFixturesDir();
            const expectedPath = path.join(fixturesDir, `${fixtureName}.memory.json`);
            throw new FixtureError('MISSING_MEMORY_FIXTURE', expectedPath);
        }
    }

    const metricsConfig = MetricsReport.resolveConfig(opts);

    // Pipeline:
    // 1. prepareServer — server + rooms + terrain.
    // 2. addBots — users, code, memory, console. Bot is created before
    //    materialize so room objects can be linked to `bot.id`
    //    via defaultBotUserId.
    // 3. materializeRoom — controller, spawn, sources, structures, creeps
    //    are described explicitly in spec. No other placeholders.
    // 4. server.start — game engine.
    const distDir = resolveDistDir(opts);
    const cacheBase = resolveCacheBase(opts);

    const prepared = await prepareServer({
        rooms: opts.rooms.map((r) => r.name),
        cacheDir: path.join(cacheBase, `w-${Date.now()}-${process.pid}-${randomUUID()}`),
        optimizations: opts.optimizations,
    });

    const { server, adapter, engineWatch } = prepared;
    const cleanups = [
        async () => {
            try {
                engineWatch.dispose();
            } finally {
                await prepared.dispose();
            }
        },
    ];
    async function release() {
        let firstError;
        while (cleanups.length) {
            try {
                await cleanups.pop()();
            } catch (error) {
                firstError ??= error;
            }
        }
        if (firstError) throw firstError;
    }
    try {
        const added = await addBots({
            adapter,
            bots: opts.bots || [],
            distDir,
            profiling: opts.profiling,
        });
        const { bots, resolvedBots } = added;
        const defaultBotUserId = bots[opts.bots?.[0]?.username]?.id;

        // Build per-room user-id lookup: first bot claiming a room wins.
        /** @type {Object<string, string>} */
        const roomToBotUserId = {};
        for (const botSpec of opts.bots || []) {
            const rooms = Array.isArray(botSpec.rooms) ? botSpec.rooms : [botSpec.rooms];
            for (const room of rooms) {
                if (!roomToBotUserId[room]) {
                    roomToBotUserId[room] = bots[botSpec.username]?.id;
                }
            }
        }

        const roomStatus = await materializeRooms(opts.rooms, adapter, defaultBotUserId, roomToBotUserId);

        await server.start();

        // Engine processes exist only after start() — activate the fail-fast
        // engine watch (attaches exit listeners; routes dispose so the expected
        // shutdown is not recorded as an engine death).
        cleanups[0] = engineWatch.activate(prepared.dispose);

        const report = createEmptyReport();

        const globalLogLevel = opts.logLevel || DEFAULT_LOG_LEVEL;
        const maxConsoleLines = opts.maxConsoleLines || DEFAULT_MAX_CONSOLE_LINES;

        await initializeBots(bots, resolvedBots, adapter, opts, report, globalLogLevel, maxConsoleLines, cleanups);

        // ── Restore world state from snapshot (overwrite materialized DB) ─
        // Called after room materialization + bot initialization so that
        // the DB and env are fully set up before we overwrite them.
        if (snapshot) {
            const { restoreState } = require('./restoreState');

            // Map old bot user ids (from the snapshot) to the ids of the
            // freshly created bots. `addBots` assigns new random ids, so
            // restored objects would otherwise belong to unknown users and
            // the bots could not control their restored spawns/controllers.
            /** @type {Object<string, string>} */
            const userIdMap = {};
            const botConfig = snapshot.meta.botConfig || {};
            for (const [username, cfg] of Object.entries(botConfig)) {
                if (cfg && cfg.id && bots[username]) {
                    userIdMap[cfg.id] = bots[username].id;
                }
            }

            // Backward compatibility: snapshots captured before botConfig
            // stored bot ids. For a single-bot snapshot, infer the old id
            // from restored object ownership (any owner except system users).
            const hasStoredIds = Object.values(botConfig).some((cfg) => cfg && cfg.id);
            if (!hasStoredIds && snapshot.meta.bots?.length === 1 && Object.keys(bots).length === 1) {
                const username = snapshot.meta.bots[0];
                const newId = bots[username]?.id;
                if (newId) {
                    for (const doc of snapshot.db['rooms.objects'] || []) {
                        if (doc.user && doc.user !== INVADER_USER_ID && doc.user !== SOURCE_KEEPER_USER_ID) {
                            userIdMap[doc.user] = newId;
                            break;
                        }
                    }
                }
            }

            await restoreState(adapter, bots, snapshot, { report, userIdMap });
            // report.ticksRun is already set to snapshot.env.gameTime by restoreState
        }

        const startTime = Date.now();

        // ─── Event registry ──────────────────────────────────────────────────
        const { register: registerEvent, dispatch: dispatchEvents } = createEventRegistry();
        registerDefaultEvents({ register: registerEvent });

        const helpers = createWorldHelpers(adapter, defaultBotUserId, roomToBotUserId, bots);
        cleanups.push(() => helpers.disposeEvalInBot());
        return bindWorld({
            server,
            adapter,
            engineWatch,
            bots,
            resolvedBots,
            report,
            roomStatus,
            metricsConfig,
            optimizations: prepared.optimizations,
            startTime,
            registerEvent,
            dispatchEvents,
            helpers,
            release,
        });
    } catch (error) {
        try {
            await release();
        } catch (cleanupError) {
            console.warn('[createWorld] Failed to clean up after startup error:', cleanupError);
        }
        throw error;
    }
}

/**
 * Builds a canonical room specification.
 *
 * Algorithm:
 * - if `roomFixture` is a string, load by name from registry;
 * - if `roomFixture` is an object, use as inline fixture;
 * - if `roomFixture` is absent — assemble inline fields (controller, sources, structures, creeps, hostiles);
 * - apply `roomOverrides` on top of the base;
 * - set `roomName` on each object so materialize knows
 *   where to put it in the DB;
 * - if a bot claims this room via `roomToBotUserId`, its userId is used for
 *   objects without an explicit userId; otherwise falls back to `defaultBotUserId`.
 *
 * @param {RoomSpecInput} roomInput
 * @param {string} name - roomName
 * @param {string} [defaultBotUserId] — fallback _id (first bot)
 * @param {Object<string, string>} [roomToBotUserId] — per-room bot user id lookup
 * @returns {Promise<RoomSpecCanonical>}
 */
async function buildCanonicalRoom(roomInput, name, defaultBotUserId, roomToBotUserId) {
    /** @type {RoomFixtureSpec | {controller, sources, structures, creeps, hostiles}} */
    let base;

    if (typeof roomInput.roomFixture === 'string') {
        const loaded = loadRoomFixture(roomInput.roomFixture);
        if (!loaded) {
            const available = Object.keys(ROOM_FIXTURES);
            const suggestions =
                available.length > 0
                    ? [`Available room fixtures: ${available.join(', ')}`]
                    : ['No room fixtures are currently registered.'];
            throw new FixtureError(
                'MISSING_ROOM_FIXTURE',
                roomInput.roomFixture,
                {
                    title: `Room fixture '${roomInput.roomFixture}' not found`,
                },
                suggestions,
            );
        }
        base = loaded.fixture;
    } else if (roomInput.roomFixture && typeof roomInput.roomFixture === 'object') {
        // inline fixture
        base = roomInput.roomFixture;
    } else {
        // no fixture — assemble from inline fields
        base = {
            controller: roomInput.controller,
            sources: roomInput.sources || [],
            structures: roomInput.structures || [],
            creeps: roomInput.creeps || [],
            hostiles: roomInput.hostiles || [],
            terrain: roomInput.terrain,
        };
    }

    // apply overrides
    if (roomInput.roomOverrides) {
        base = applyRoomOverrides(base, roomInput.roomOverrides);
    }

    // final canonicalRoom with fixed roomName and userId on each object
    // For hostiles - user - '2'
    // Note: explicit userId: undefined is preserved (no default applied)
    /** @param {Object} s @param {boolean} [userInvader] */
    const applyDefaults = (s, userInvader) => {
        let resolvedUserId;
        if (userInvader) {
            resolvedUserId = INVADER_USER_ID;
        } else if (s.userId !== undefined) {
            // explicit userId (including null/explicit falsy values) — preserve as-is
            resolvedUserId = s.userId;
        } else {
            // no userId specified — apply default
            resolvedUserId = resolveDefaultUserId(name, roomToBotUserId, defaultBotUserId);
        }
        return {
            ...s,
            roomName: s.roomName || name,
            userId: resolvedUserId,
        };
    };

    /** @type {RoomSpecCanonical} */
    return {
        name,
        controller: base.controller ? applyDefaults(base.controller) : undefined,
        sources: (base.sources || []).map((s) => applyDefaults(s)),
        structures: (base.structures || []).map((s) => applyDefaults(s)),
        creeps: (base.creeps || []).map((s) => applyDefaults(s)),
        hostiles: (base.hostiles || []).map((s) => applyDefaults(s, true)),
        terrain: base.terrain,
    };
}

module.exports = { initializeWorld, buildCanonicalRoom, resolveDistDir, resolveCacheBase, resolveSnapshotsDir };
