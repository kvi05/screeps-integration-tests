'use strict';

const fs = require('fs');
const path = require('path');

/**
 * @typedef {Object} SnapshotDump — full world snapshot sent by worker via viewer:snapshot-data IPC
 * @property {{scenario:string, timestamp:string, tick:number, bots:string[], rooms:string[]}} meta
 * @property {{'rooms.objects':Object[], 'rooms.terrain':Object[], 'rooms.flags':Object[]}} db
 * @property {{gameTime:number, memory:Object<string,Object>, roomStatus:Object|null, accessibleRooms:string[]|null}} env
 */

/**
 * Bind worker messages to one Viewer session. The queue handles frames
 * and filters results from cancelled jobs before calling this handler.
 * Snapshot write errors are logged without acknowledging the save.
 *
 * @param {Object} deps
 * @param {import('./server').UiServer} deps.uiServer
 * @param {ReturnType<typeof import('./memoryHistory').createMemoryHistory>} deps.memoryHistory
 * @param {string} deps.snapshotsDir
 * @returns {(msg: Object, child?: import('child_process').ChildProcess) => void}
 */
function createWorkerMessageHandler({ uiServer, memoryHistory, snapshotsDir }) {
    return function routeIpcMessage(msg, child) {
        switch (msg.type) {
            case 'viewer:status':
                uiServer.updateStatus(msg);
                break;
            case 'viewer:snapshot':
                if (msg.data) {
                    try {
                        const dir = snapshotsDir;
                        fs.mkdirSync(dir, { recursive: true });
                        const filename = `snapshot-${Date.now()}.json`;
                        fs.writeFileSync(path.join(dir, filename), JSON.stringify(msg.data, null, 2));
                        console.log(`[viewer] Snapshot saved: ${path.join(dir, filename)}`);
                    } catch (err) {
                        console.error(`[viewer] Failed to save snapshot: ${err.message}`);
                    }
                }
                break;
            case 'viewer:snapshot-data':
                if (msg.dump) {
                    /** @type {SnapshotDump} */
                    const dump = msg.dump;
                    try {
                        const dir = snapshotsDir;
                        fs.mkdirSync(dir, { recursive: true });
                        // Extract scenario name from path: /path/to/my-scenario.scenario.js → my-scenario
                        const scenarioRaw = dump.meta.scenario || '';
                        const scenarioName =
                            path
                                .basename(scenarioRaw)
                                .replace(/\.scenario\.js$/, '')
                                .replace(/[<>:"/\\|?*]/g, '_') || 'unknown';

                        // Human-readable timestamp: YYYY-MM-DD_HH-mm
                        const now = new Date();
                        const pad = (n) => String(n).padStart(2, '0');
                        const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
                        const filename = `snapshot-${scenarioName}-tick${dump.meta.tick}-${ts}.json`;
                        const filepath = path.join(dir, filename);
                        fs.writeFileSync(filepath, JSON.stringify(dump));
                        console.log(`[viewer] Snapshot saved: ${filepath}`);
                        if (child && child.connected) {
                            child.send({
                                type: 'viewer:snapshot-saved',
                                path: filepath,
                            });
                        }
                    } catch (err) {
                        console.error(`[viewer] Failed to save snapshot: ${err.message}`);
                    }
                }
                break;
            case 'viewer:snapshot-error':
                console.error(`[viewer] Snapshot save failed: ${msg.error}`);
                break;
            case 'viewer:restored':
                uiServer.updateStatus({
                    state: 'running',
                    tick: msg.tick,
                });
                // Tell clients to reset their local frame buffer
                uiServer.broadcastRestored(msg.tick);
                break;
            case 'viewer:restore-error':
                console.error(`[viewer] Restore failed: ${msg.error}`);

                // Broadcast error to SSE clients so UI can display it.
                // Do NOT call updateStatus here — the worker already sends
                // the correct state via viewer:status (preserving wasPaused).
                uiServer.broadcastError('restore', msg.error || 'Unknown restore error');
                break;
            case 'viewer:scenario-result':
                uiServer.broadcastScenarioResult(msg);
                break;
            case 'viewer:worker-stats': {
                // Worker self-reported resource usage (scenario processes —
                // the parent's own stats in /api/stats don't cover them).
                // Strip the message type — the payload is stored/exposed
                // verbatim in /api/stats and the transport field is not a
                // resource stat.

                const { type: _msgType, ...workerStats } = msg;
                uiServer.setWorkerStats(workerStats);
                break;
            }
            case 'viewer:disposed':
                // Nothing to clean up here — the job leaves the runner
                // registry when its worker exits (see scenarioRunner.js).
                break;
            case 'viewer:memory':
                memoryHistory.push({
                    tick: msg.tick,
                    bots: msg.bots,
                });
                break;
            case 'viewer:memory-request':
                if (msg.tick !== undefined && msg.bots) {
                    /** @type {Object<string, Object>} */
                    const memories = {};
                    for (const username of msg.bots) {
                        const mem = memoryHistory.reconstruct(msg.tick, username);
                        if (mem !== null) {
                            memories[username] = mem;
                        }
                    }
                    if (child && child.connected) {
                        child.send({
                            type: 'viewer:memory-reconstruct',
                            tick: msg.tick,
                            memories,
                        });
                    }
                }
                break;
        }
    };
}

module.exports = { createWorkerMessageHandler };
