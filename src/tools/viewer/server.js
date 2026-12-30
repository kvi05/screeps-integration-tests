'use strict';

/**
 * @file HTTP + SSE server for the browser viewer.
 *
 * Responsibility:
 *   Serves the viewer UI (static files from ui/dist/), provides an SSE endpoint
 *   for streaming per-tick snapshots from the running scenario, and REST
 *   endpoints for future scenario management (Phase 2).
 *
 * Architecture:
 *   The server runs in the parent process (bin/screeps-integration-tests.js),
 *   surviving worker process.exit(0). Workers send viewer:frame messages via
 *   IPC, which the parent broadcasts to all SSE clients.
 *
 * @module tools/viewer/server
 */

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { getFreePort } = require('../../lib/runtime/port');

// ─── SSE helpers ────────────────────────────────────────────────────────────

/** @type {number} SSE heartbeat interval (ms) — keeps connection alive through idle proxies */
const SSE_HEARTBEAT_MS = 15000;
/** @type {number} Default viewer speed (ticks/second; 1000 = realtime) */
const DEFAULT_VIEWER_SPEED = 1000;

/**
 * Opens an SSE connection to a client.
 * Anti-buffering headers so events flush immediately; a 15s heartbeat
 * keeps the connection alive through idle proxies.
 *
 * @param {http.ServerResponse} res
 * @returns {{ send: (type:string, data?:*) => void, sendRaw: (event:string) => void, close: () => void }}
 */
function openSse(res) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    let closed = false;
    const heartbeat = setInterval(() => sendRaw(': hb\n\n'), SSE_HEARTBEAT_MS);

    function close() {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        try {
            res.end();
        } catch {
            /* already ended */
        }
    }

    function sendRaw(event) {
        if (closed) return;
        try {
            res.write(event);
        } catch {
            close();
        }
    }

    res.on('close', close);
    res.on('error', close);
    sendRaw(': connected\n\n');

    return {
        send(type, data) {
            if (closed) return;
            try {
                res.write(`event: ${type}\n`);
                res.write(`data: ${JSON.stringify(data === undefined ? null : data)}\n\n`);
            } catch {
                close();
            }
        },
        sendRaw,
        close,
    };
}

// ─── MIME types ─────────────────────────────────────────────────────────────

/** @type {Object<string,string>} */
const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
};

/**
 * Returns the OS-specific command that opens a folder in the system file
 * manager. Pure function (no process.platform access) so all platform
 * branches can be unit-tested on any OS.
 *
 * @param {string} platform — a Node.js `process.platform` value
 * @returns {string} command name to spawn
 */
function getOpenCommand(platform) {
    if (platform === 'win32') return 'explorer';
    if (platform === 'darwin') return 'open';
    // Everything else (linux, freebsd, openbsd…) — freedesktop standard
    return 'xdg-open';
}

/**
 * Serves a static file with the correct MIME type using streaming I/O.
 *
 * @param {http.ServerResponse} res
 * @param {string} filePath
 * @returns {boolean} true if the file was found and served
 */
function serveStatic(res, filePath) {
    let stat;
    try {
        stat = fs.statSync(filePath);
    } catch {
        return false;
    }
    if (stat.isDirectory()) {
        return false;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';

    try {
        const stream = fs.createReadStream(filePath);
        res.writeHead(200, { 'Content-Type': mime });
        stream.pipe(res);
        stream.on('error', () => {
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Internal Server Error');
            }
        });
        return true;
    } catch {
        return false;
    }
}

// ─── UiServer class ─────────────────────────────────────────────────────────

/**
 * Manages the HTTP server for the viewer UI.
 *
 * @typedef {Object} UiServer
 * @property {number} port — the port the server is listening on
 * @property {(scenario:string, maxTicks:number, replayBuffer?:number, paused?:boolean) => void} broadcastStart — send start event to all SSE clients
 * @property {(frame: Object) => void} broadcast — send a frame to all SSE clients
 * @property {(terrain: Object) => void} broadcastTerrain — send terrain data to all SSE clients
 * @property {(result: {scenario:string, status:string, time:number, totalTicks:number}) => void} broadcastScenarioResult — send scenario result to all SSE clients
 * @property {(scenario:string, status:string) => void} broadcastScenarioStatus — send a scenario status transition (e.g. pending → running) to all SSE clients
 * @property {(status: {state?:string, tick?:number, speed?:number, scenario?:string}) => void} updateStatus — update cached status and broadcast to SSE
 * @property {(stats: {pid:number, [k:string]: *}) => void} setWorkerStats — store the latest self-reported worker resource stats (per pid)
 * @property {(pid: number) => void} deleteWorkerStats — drop a worker's stats entry (worker exited)
 * @property {() => Promise<void>} close — stop the server
 */

/**
 * Creates and starts the viewer UI server.
 *
 * @param {Object} [opts]
 * @param {number} [opts.port] — explicit port (default: auto via getFreePort)
 * @param {string} [opts.distDir] — path to ui/dist/ (default: computed relative to this file)
 * @param {Function} [opts.sendCommand] — callback to forward commands to worker: (cmd) => void
 * @param {string} [opts.snapshotsDir] — directory for saved world snapshots (*.json)
 * @param {string} [opts.scenariosDir] — directory containing *.scenario.js files
 * @param {import('../../lib/types').Optimizations} [opts.optimizations] — resolved launch requests for Viewer delivery
 * @param {Function} [opts.onRunScenario] — callback to run a scenario: (scenarioPath, interactive) => void
 * @param {Function} [opts.onRunFromSnapshot] — callback to launch from snapshot: (snapshotData) => void
 * @param {Function} [opts.onRunAll] — callback to run all scenarios: atomically stop everything, then queue the full suite
 * @param {Function} [opts.onStopAll] — callback to stop all running scenarios and clear the queue
 * @param {{scenario:string, maxTicks:number, replayBuffer:number}} [opts.lastStart] — last start info to re-send to late-connecting SSE clients
 * @param {Object} [opts.memoryHistory] — Memory history ring buffer for /api/memory endpoint
 * @returns {Promise<UiServer>}
 */
async function createUiServer(opts = {}) {
    const port = opts.port || (await getFreePort());

    // Compute the path to ui/dist relative to this file's location
    const distDir = opts.distDir || path.resolve(__dirname, 'dist');

    // Snapshots directory — defaults to ./snapshots in cwd if not configured
    const snapshotsDir = opts.snapshotsDir || path.join(process.cwd(), 'snapshots');

    /** @type {Set<ReturnType<typeof openSse>>} */
    const sseClients = new Set();
    const singleSseSerialization = opts.optimizations?.viewerSingleSseSerialization === true;

    /**
     * Latest resource stats per scenario worker (pid → stats payload).
     * Workers self-report every WORKER_STATS_INTERVAL_MS via the
     * `viewer:worker-stats` IPC message; the parent forwards them here.
     * Entries are removed when the worker exits (deleteWorkerStats).
     * @type {Map<number, Object>}
     */
    const workerStats = new Map();

    /** @type {{ state: string, tick: number, speed: number, scenario: string }} */
    const serverStatus = { state: 'idle', tick: 0, speed: DEFAULT_VIEWER_SPEED, scenario: '' };

    /** @type {Object|null} Latest frame before encoding, or for legacy per-client serialization */
    let lastFrame = null;
    /** @type {string|null} Complete SSE event, cached on first delivery in the optimized mode */
    let lastFrameEvent = null;
    /** @type {number|null} Latest frame's tick, retained for the stats endpoint after encoding */
    let lastFrameTick = null;
    /** @type {Object|null} Last broadcast terrain — re-sent to late-connecting SSE clients */
    let lastTerrain = null;

    /** @param {ReturnType<typeof openSse>} client */
    function sendLastFrame(client) {
        if (!singleSseSerialization) {
            if (lastFrame) client.send('frame', lastFrame);
            return;
        }

        if (lastFrame) {
            const frame = lastFrame;
            lastFrame = null;
            try {
                lastFrameEvent = `event: frame\ndata: ${JSON.stringify(frame)}\n\n`;
            } catch {
                // Skip an unencodable frame. A later frame can still be delivered.
                return;
            }
        }
        if (lastFrameEvent !== null) client.sendRaw(lastFrameEvent);
    }

    /**
     * Reads and parses a JSON request body.
     * @param {http.IncomingMessage} req
     * @returns {Promise<Object>}
     */
    function readBody(req) {
        return new Promise((resolve, reject) => {
            let body = '';
            req.on('data', (chunk) => (body += chunk));
            req.on('end', () => {
                try {
                    resolve(body ? JSON.parse(body) : {});
                } catch {
                    reject(new Error('Invalid JSON'));
                }
            });
            req.on('error', reject);
        });
    }

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', `http://localhost:${port}`);
        const pathname = url.pathname;

        // SSE endpoint
        if (pathname === '/api/sse') {
            const sse = openSse(res);
            sseClients.add(sse);
            res.on('close', () => sseClients.delete(sse));
            // Re-send last known status to new client
            sse.send('status', {
                state: serverStatus.state,
                tick: serverStatus.tick,
                speed: serverStatus.speed,
                scenario: serverStatus.scenario,
            });
            // Re-send last start if available (for late-connecting clients in
            // interactive mode). Merge in the CURRENT paused state — the
            // paused flag stored at scenario launch time goes stale once the
            // server is paused/resumed.
            if (opts.lastStart) {
                sse.send('start', {
                    ...opts.lastStart,
                    paused: serverStatus.state !== 'running',
                });
            }
            // Re-send last terrain and frame so late clients render immediately.
            // Order matters: `start` resets the client buffer, terrain + frame
            // repopulate it right after.
            if (lastTerrain) {
                sse.send('terrain', lastTerrain);
            }
            sendLastFrame(sse);
            return;
        }

        // ─── REST: Live Server Control ─────────────────────────────────────

        // POST /api/pause — pause the server
        if (pathname === '/api/pause' && req.method === 'POST') {
            if (opts.sendCommand) {
                opts.sendCommand({ type: 'viewer:cmd', action: 'pause' });
            }
            serverStatus.state = 'paused';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, state: 'paused' }));
            return;
        }

        // POST /api/resume — resume the server
        if (pathname === '/api/resume' && req.method === 'POST') {
            if (opts.sendCommand) {
                opts.sendCommand({ type: 'viewer:cmd', action: 'resume' });
            }
            serverStatus.state = 'running';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, state: 'running' }));
            return;
        }

        // POST /api/step — execute N ticks then pause
        if (pathname === '/api/step' && req.method === 'POST') {
            let body;
            try {
                body = await readBody(req);
            } catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid JSON body' }));
                return;
            }
            const n = body.n || 1;
            if (opts.sendCommand) {
                opts.sendCommand({ type: 'viewer:cmd', action: 'step', params: { n } });
            }
            serverStatus.state = 'stepping';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, steps: n }));
            return;
        }

        // POST /api/speed — set server speed
        if (pathname === '/api/speed' && req.method === 'POST') {
            let body;
            try {
                body = await readBody(req);
            } catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid JSON body' }));
                return;
            }
            const speed = body.speed || 1;
            if (opts.sendCommand) {
                opts.sendCommand({ type: 'viewer:cmd', action: 'setSpeed', params: { speed } });
            }
            serverStatus.speed = speed;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, speed }));
            return;
        }

        // GET /api/status — current server status
        if (pathname === '/api/status' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(serverStatus));
            return;
        }

        // GET /api/stats — resource usage of the viewer backend (parent
        // process) and the host system. The client polls this for the
        // Resources panel; all numbers are plain bytes/microseconds so the
        // UI can format and rate-compute them.
        if (pathname === '/api/stats' && req.method === 'GET') {
            const mu = process.memoryUsage();
            const cu = process.cpuUsage();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
                JSON.stringify({
                    process: {
                        pid: process.pid,
                        uptimeSec: process.uptime(),
                        rss: mu.rss,
                        heapUsed: mu.heapUsed,
                        heapTotal: mu.heapTotal,
                        external: mu.external,
                        // Cumulative CPU time — the client diffs two polls to
                        // get a percentage/rate.
                        cpuUserUsec: cu.user,
                        cpuSystemUsec: cu.system,
                    },
                    system: {
                        totalMem: os.totalmem(),
                        freeMem: os.freemem(),
                        loadavg: os.loadavg(),
                        platform: `${os.platform()}/${os.arch()}`,
                        cpus: os.cpus().length,
                    },
                    viewer: {
                        state: serverStatus.state,
                        scenario: serverStatus.scenario,
                        sseClients: sseClients.size,
                        memoryHistoryTicks: opts.memoryHistory ? opts.memoryHistory.size() : null,
                        replayBuffer: opts.lastStart ? opts.lastStart.replayBuffer || null : null,
                        lastFrameTick,
                        // Scenario workers (child processes) — self-reported
                        // stats. The process section above covers ONLY the
                        // parent; scenarios run in forked workers.
                        workers: [...workerStats.values()],
                    },
                }),
            );
            return;
        }

        // GET /api/memory?tick=N&bot=username — reconstruct bot Memory at tick N
        if (pathname === '/api/memory' && req.method === 'GET') {
            const tick = parseInt(url.searchParams.get('tick') || '0', 10);
            const bot = url.searchParams.get('bot') || '';
            if (!opts.memoryHistory) {
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Memory history not available' }));
                return;
            }
            const mem = opts.memoryHistory.reconstruct(tick, bot);
            if (mem === null) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'No Memory data for this tick/bot' }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(mem));
            return;
        }

        // ─── REST: Scenario Management ────────────────────────────────────

        // GET /api/scenarios — list *.scenario.js files
        if (pathname === '/api/scenarios' && req.method === 'GET') {
            const scenarios = [];
            if (opts.scenariosDir) {
                try {
                    const entries = fs.readdirSync(opts.scenariosDir);
                    for (const entry of entries) {
                        if (entry.endsWith('.scenario.js')) {
                            const name = entry.replace('.scenario.js', '');
                            const stat = fs.statSync(path.join(opts.scenariosDir, entry));
                            scenarios.push({
                                name,
                                file: entry,
                                size: stat.size,
                                modified: stat.mtime.toISOString(),
                            });
                        }
                    }
                    // smoke-* first, then alphabetical
                    scenarios.sort((a, b) => {
                        if (a.name.startsWith('smoke-') && !b.name.startsWith('smoke-')) return -1;
                        if (!a.name.startsWith('smoke-') && b.name.startsWith('smoke-')) return 1;
                        return a.name.localeCompare(b.name);
                    });
                } catch {
                    // Directory doesn't exist — return empty list
                }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ scenarios }));
            return;
        }

        // POST /api/run — launch a scenario
        if (pathname === '/api/run' && req.method === 'POST') {
            let body;
            try {
                body = await readBody(req);
            } catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid JSON body' }));
                return;
            }
            const scenarioName = body.scenario;
            const interactive = body.interactive !== undefined ? body.interactive : true;
            if (!scenarioName) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Missing "scenario" field' }));
                return;
            }
            if (opts.onRunScenario) {
                const scenarioPath = opts.scenariosDir
                    ? path.join(opts.scenariosDir, `${scenarioName}.scenario.js`)
                    : scenarioName;
                opts.onRunScenario(scenarioPath, interactive);
                // Status is NOT set here — queueing a job is not running it.
                // The parent updates the status when a worker actually starts
                // (see processQueue in runViewerMode).
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, scenario: scenarioName, interactive }));
            return;
        }

        // POST /api/run-all — atomically stop everything and queue all scenarios.
        // One request performs the whole restart, so repeated Run All clicks
        // can never duplicate queue entries.
        if (pathname === '/api/run-all' && req.method === 'POST') {
            if (opts.onRunAll) {
                opts.onRunAll();
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
        }

        // POST /api/stop-all — stop all running scenarios (graceful dispose)
        // and clear the pending queue
        if (pathname === '/api/stop-all' && req.method === 'POST') {
            if (opts.onStopAll) {
                opts.onStopAll();
            }
            serverStatus.state = 'idle';
            serverStatus.tick = 0;
            serverStatus.scenario = '';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
        }

        // ─── REST: Save/Load/Rewind Snapshot ──────────────────────────────

        // POST /api/save-snapshot — save current state to file
        if (pathname === '/api/save-snapshot' && req.method === 'POST') {
            if (opts.sendCommand) {
                opts.sendCommand({ type: 'viewer:cmd', action: 'saveSnapshot' });
            }
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, message: 'Snapshot save in progress' }));
            return;
        }

        // POST /api/load-snapshot — load state from uploaded JSON
        if (pathname === '/api/load-snapshot' && req.method === 'POST') {
            let body;
            try {
                body = await readBody(req);
            } catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid JSON body' }));
                return;
            }
            if (opts.sendCommand) {
                opts.sendCommand({
                    type: 'viewer:cmd',
                    action: 'loadSnapshot',
                    params: { snapshot: body.data || body },
                });
            }
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, message: 'Snapshot load in progress' }));
            return;
        }

        // POST /api/restore-tick — rewind to a past tick
        if (pathname === '/api/restore-tick' && req.method === 'POST') {
            let body;
            try {
                body = await readBody(req);
            } catch {
                body = {};
            }
            const tick = body.tick !== undefined ? body.tick : parseInt(url.searchParams.get('tick') || '0', 10);
            if (opts.sendCommand) {
                opts.sendCommand({
                    type: 'viewer:cmd',
                    action: 'restoreTick',
                    params: { tick },
                });
            }
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, message: `Restore to tick ${tick} in progress` }));
            return;
        }

        // POST /api/run-from-snapshot — launch a scenario from a snapshot.
        // Accepts either { snapshotFile } (read from the snapshots dir) or
        // { data } (inline snapshot JSON — launched directly, not persisted).
        if (pathname === '/api/run-from-snapshot' && req.method === 'POST') {
            let body;
            try {
                body = await readBody(req);
            } catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid JSON' }));
                return;
            }

            let snapshotData;
            if (body.data !== undefined) {
                // Inline snapshot — launch directly, nothing is written to disk.
                // Fail early on malformed payloads instead of letting the worker
                // fail asynchronously after the client already got `ok`.
                const data = body.data;
                const isObject = data !== null && typeof data === 'object' && !Array.isArray(data);
                if (
                    !isObject ||
                    !data.db ||
                    !data.db['rooms.objects'] ||
                    !data.env ||
                    data.env.gameTime === undefined
                ) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            error: "Invalid snapshot data — expected { db: { 'rooms.objects': [...] }, env: { gameTime: N } }",
                        }),
                    );
                    return;
                }
                snapshotData = data;
            } else {
                const snapshotFile = body.snapshotFile;
                if (!snapshotFile) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Missing snapshotFile or data' }));
                    return;
                }
                // Security: use path.basename to strip any path traversal
                const safeName = path.basename(snapshotFile);
                if (!safeName || !safeName.endsWith('.json')) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Invalid filename' }));
                    return;
                }
                const filePath = path.join(snapshotsDir, safeName);
                // Security: ensure the resolved path is still inside snapshotsDir
                if (!filePath.startsWith(snapshotsDir)) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Forbidden' }));
                    return;
                }
                // Read snapshot from disk
                try {
                    snapshotData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
                } catch {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Snapshot not found or invalid' }));
                    return;
                }
            }

            // Launch: fork worker with restoreSnapshot
            if (opts.onRunFromSnapshot) {
                opts.onRunFromSnapshot(snapshotData);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
        }

        // DELETE /api/snapshots/:file — delete a saved snapshot
        if (pathname.startsWith('/api/snapshots/') && req.method === 'DELETE') {
            // Extract filename: /api/snapshots/my-file.json → my-file.json
            const fileName = decodeURIComponent(pathname.slice('/api/snapshots/'.length));
            // Security: use path.basename to strip any path traversal
            const safeName = path.basename(fileName);
            if (!safeName || !safeName.endsWith('.json')) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid filename' }));
                return;
            }
            const filePath = path.join(snapshotsDir, safeName);
            // Security: ensure the resolved path is still inside snapshotsDir
            if (!filePath.startsWith(snapshotsDir)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Forbidden' }));
                return;
            }
            try {
                fs.unlinkSync(filePath);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            } catch {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'File not found' }));
            }
            return;
        }

        // GET /api/snapshots — list saved snapshot files with metadata
        if (pathname === '/api/snapshots' && req.method === 'GET') {
            /** @type {Array<{file:string, size:number, modified:string, tick?:number, scenario?:string}>} */
            const snapshots = [];
            try {
                const entries = fs.readdirSync(snapshotsDir);
                for (const entry of entries) {
                    if (entry.endsWith('.json')) {
                        const fullPath = path.join(snapshotsDir, entry);
                        const stat = fs.statSync(fullPath);
                        const item = {
                            file: entry,
                            size: stat.size,
                            modified: stat.mtime.toISOString(),
                        };
                        // Parse meta for tick + scenario (best-effort)
                        try {
                            const data = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
                            if (data.meta) {
                                item.tick = data.meta.tick;
                                item.scenario = data.meta.scenario
                                    ? data.meta.scenario
                                          .split(/[/\\]/)
                                          .pop()
                                          .replace(/\.scenario\.js$/, '')
                                    : undefined;
                            }
                        } catch {
                            /* corrupted file — skip meta */
                        }
                        snapshots.push(item);
                    }
                }
                snapshots.sort((a, b) => b.modified.localeCompare(a.modified));
            } catch {
                // Directory doesn't exist — return empty list
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ snapshots }));
            return;
        }

        // POST /api/open-snapshots-folder — open the snapshots directory in
        // the OS file manager (Explorer/Finder/xdg-open). The viewer is a
        // localhost tool, so the folder lives on the machine running the
        // server — the browser cannot open it directly.
        if (pathname === '/api/open-snapshots-folder' && req.method === 'POST') {
            // Create the directory if it doesn't exist yet — opening a
            // non-existent folder fails silently in most file managers.
            fs.mkdirSync(snapshotsDir, { recursive: true });
            const command = getOpenCommand(process.platform);
            try {
                const child = cp.spawn(command, [snapshotsDir], { detached: true, stdio: 'ignore' });
                child.unref();
                // Spawn failures (e.g. ENOENT on headless Linux without
                // xdg-utils) are reported asynchronously via the 'error'
                // event, which Node emits on process.nextTick — before the
                // setImmediate below runs. So the client gets an honest 500
                // instead of a silent ok when no file manager is available.
                let settled = false;
                child.on('error', (err) => {
                    if (settled) return;
                    settled = true;
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: `Failed to open folder: ${err.message}` }));
                });
                setImmediate(() => {
                    if (settled) return;
                    settled = true;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true, path: snapshotsDir }));
                });
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: `Failed to open folder: ${err.message}` }));
            }
            return;
        }

        // GET /snapshots/:filename — serve a saved snapshot file
        if (pathname.startsWith('/snapshots/') && req.method === 'GET') {
            const requestedFile = path.basename(pathname); // strip path traversal
            if (!requestedFile || !requestedFile.endsWith('.json')) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Not found' }));
                return;
            }
            const filePath = path.join(snapshotsDir, requestedFile);
            // Security: ensure the resolved path is still inside snapshotsDir
            if (!filePath.startsWith(snapshotsDir)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Forbidden' }));
                return;
            }
            if (serveStatic(res, filePath)) {
                return;
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Snapshot file not found' }));
            return;
        }

        // POST /api/dispose — stop current interactive scenario
        if (pathname === '/api/dispose' && req.method === 'POST') {
            if (opts.sendCommand) {
                opts.sendCommand({ type: 'viewer:cmd', action: 'dispose' });
            }
            serverStatus.state = 'idle';
            serverStatus.tick = 0;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
        }

        // Static files
        let filePath;
        // Strip leading '/' so path.join doesn't treat pathname as absolute (Windows)
        const rel = pathname.replace(/^\//, '');
        if (pathname === '/') {
            filePath = path.join(distDir, 'index.html');
        } else if (pathname.startsWith('/assets/')) {
            filePath = path.join(distDir, rel);
        } else {
            // Try as a direct file path under dist
            filePath = path.join(distDir, rel);
        }

        if (serveStatic(res, filePath)) {
            return;
        }

        // Fallback: SPA — serve index.html for any unknown route
        const indexPath = path.join(distDir, 'index.html');
        if (serveStatic(res, indexPath)) {
            return;
        }

        // Nothing found
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
    });

    return new Promise((resolve, reject) => {
        server.listen(port, '127.0.0.1', () => {
            /** @type {UiServer} */
            const uiServer = {
                port,

                /**
                 * Update the cached server status (called by parent on viewer:status IPC).
                 * @param {{state?:string, tick?:number, speed?:number, scenario?:string}} status
                 */
                updateStatus(status) {
                    if (status.state !== undefined) serverStatus.state = status.state;
                    if (status.tick !== undefined) serverStatus.tick = status.tick;
                    if (status.speed !== undefined) serverStatus.speed = status.speed;
                    if (status.scenario !== undefined) serverStatus.scenario = status.scenario;
                    // Broadcast status to all SSE clients
                    for (const client of sseClients) {
                        client.send('status', {
                            state: serverStatus.state,
                            tick: serverStatus.tick,
                            speed: serverStatus.speed,
                            scenario: serverStatus.scenario,
                        });
                    }
                },

                /**
                 * Broadcast all frame fields (including _sentAt and _size) and
                 * retain the latest frame for late-connecting clients.
                 *
                 * @param {Object} frame — the snapshot Frame
                 */
                broadcast(frame) {
                    lastFrame = frame;
                    lastFrameEvent = null;
                    lastFrameTick = frame?.gameTime ?? null;
                    for (const client of sseClients) {
                        sendLastFrame(client);
                    }
                },

                broadcastStart(scenario, maxTicks, replayBuffer, paused) {
                    // New scenario — stale frames/terrain must not leak to
                    // late-connecting clients
                    lastFrame = null;
                    lastFrameEvent = null;
                    lastFrameTick = null;
                    lastTerrain = null;
                    for (const client of sseClients) {
                        client.send('start', { scenario, maxTicks, replayBuffer, paused });
                    }
                },

                broadcastTerrain(terrain) {
                    // Keep the latest terrain for late-connecting SSE clients
                    lastTerrain = terrain;
                    for (const client of sseClients) {
                        client.send('terrain', terrain);
                    }
                },

                broadcastEnd(reason, ticksRun) {
                    for (const client of sseClients) {
                        client.send('end', { reason, ticksRun });
                    }
                },

                /**
                 * Broadcast an error event to all SSE clients.
                 * @param {string} code — error category (e.g. 'restore', 'save')
                 * @param {string} message — human-readable error message
                 */
                broadcastError(code, message) {
                    for (const client of sseClients) {
                        client.send('error', { code, message });
                    }
                },

                /**
                 * Broadcast a restore-confirmation event to all SSE clients.
                 * Signals the client to reset its local frame buffer.
                 * @param {number} tick — the tick the server was restored to
                 */
                broadcastRestored(tick) {
                    for (const client of sseClients) {
                        client.send('restored', { tick });
                    }
                },

                /**
                 * Broadcast scenario result to all SSE clients.
                 * @param {{scenario:string, status:string, time:number, totalTicks:number}} result
                 */
                broadcastScenarioResult(result) {
                    for (const client of sseClients) {
                        client.send('scenario-result', result);
                    }
                },

                /**
                 * Broadcast a scenario status transition to all SSE clients.
                 * Emitted when a queued scenario actually starts executing in
                 * a worker (pending → running), so the Scenario Manager can
                 * distinguish queued from running scenarios.
                 * @param {string} scenario — scenario name (basename without extension)
                 * @param {string} status — new status (e.g. 'running')
                 */
                broadcastScenarioStatus(scenario, status) {
                    for (const client of sseClients) {
                        client.send('scenario-status', { scenario, status });
                    }
                },

                /**
                 * Store the latest self-reported resource stats of a scenario
                 * worker (forwarded by the parent from `viewer:worker-stats`
                 * IPC). Keyed by pid, so repeated reports overwrite in place.
                 * @param {{pid:number, [k:string]: *}} stats
                 */
                setWorkerStats(stats) {
                    if (stats && typeof stats.pid === 'number') {
                        workerStats.set(stats.pid, stats);
                    }
                },

                /**
                 * Drop a worker's stats entry — called when its process
                 * exits, so /api/stats never reports dead workers.
                 * @param {number} pid
                 */
                deleteWorkerStats(pid) {
                    workerStats.delete(pid);
                },

                async close() {
                    for (const client of sseClients) {
                        client.close();
                    }
                    sseClients.clear();
                    lastFrame = null;
                    lastFrameEvent = null;
                    lastFrameTick = null;
                    lastTerrain = null;
                    return new Promise((res) => server.close(() => res()));
                },
            };

            resolve(uiServer);
        });

        server.on('error', reject);
    });
}

module.exports = { createUiServer, getOpenCommand };
