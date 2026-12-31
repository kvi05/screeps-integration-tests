'use strict';

const { fork } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { existsSync } = require('node:fs');
const path = require('node:path');

const HOST = '127.0.0.1';
const STARTUP_TIMEOUT_MS = 15_000;

/**
 * Mockup-compatible server facade backed by a dedicated engine session.
 * The worker uses one instance-owned storage client and sends lifecycle and
 * tick commands over IPC. The engine is never loaded into the worker.
 */
class EngineSession extends EventEmitter {
    #child;
    #connection;
    #started;
    #failure;
    #requests = new Map();
    #sequence = 0;

    constructor(opts) {
        super();
        const common = require('@screeps/common');
        const World = require('@cool-andre/screeps-server-mockup/dist/src/world').default;
        this.opts = { ...opts };
        this.common = { ...common, storage: common.storage.sitCreateClient() };
        const config = common.configManager.config;
        this.config = { ...config, common: { ...config.common, storage: this.common.storage } };
        this.constants = this.config.common.constants;
        this.driver = { updateAccessibleRoomsList: () => this.#send('updateAccessibleRooms') };
        this.connected = false;
        this.processes = {};
        this.world = new World(this);
    }

    getOpts() {
        return this.opts;
    }

    connect() {
        if (this.#failure) return Promise.reject(this.#failure);
        this.#connection ??= this.#launch();
        return this.#connection;
    }

    async #launch() {
        const { path: cacheDir, port, modfile, sitEngineEnvironment } = this.opts;
        const projectModfile = path.resolve('server', 'mods.json');
        const defaultModfile = existsSync(projectModfile) ? projectModfile : path.join(cacheDir, 'mods.json');
        const child = fork(path.join(__dirname, 'engineSessionWorker.js'), [], {
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
            env: {
                ...process.env,
                ...sitEngineEnvironment,
                DRIVER_MODULE: '@screeps/driver',
                DB_PATH: path.join(cacheDir, 'db.json'),
                MODFILE: modfile ?? defaultModfile,
            },
        });
        this.processes.engine_session = this.#child = child;
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (data) => {
            stderr = (stderr + data).slice(-4096);
        });
        child.on('message', ({ id, result, error }) => {
            const request = this.#requests.get(id);
            if (!request) return;
            if (error) {
                const cause = new Error(error.message);
                if (error.stack) cause.stack = error.stack;
                const failure = new Error(`[engine_session] ${request.action}: ${error.message}`, { cause });
                failure.code = error.code;
                request.reject(failure);
            } else {
                request.resolve(result);
            }
        });
        child.once('error', (error) => this.#fail(error));
        child.once('disconnect', () => {
            const details = stderr.trim();
            this.#fail(new Error(`[engine_session] IPC disconnected${details ? `\n${details}` : ''}`));
        });
        child.once('exit', (code, signal) => {
            const details = stderr.trim();
            this.#fail(new Error(`[engine_session] exited (${signal ?? code})${details ? `\n${details}` : ''}`));
        });
        try {
            const storagePort = await this.#send('initialize', { port }, STARTUP_TIMEOUT_MS);
            this.opts.port = storagePort;
            await this.common.storage._connect({
                port: storagePort,
                host: HOST,
                role: 'main',
                rpcV8: sitEngineEnvironment.SIT_OPT_ENGINE_RPC_V8,
                onRpcFailure: (message) => this.emit('storageRpcError', message),
            });
            if (this.#failure) throw this.#failure;
            this.connected = true;
            return this;
        } catch (error) {
            this.#fail(error);
            throw error;
        }
    }

    #send(action, input, timeoutMs) {
        if (this.#failure) return Promise.reject(this.#failure);
        const id = ++this.#sequence;
        let timer;
        return new Promise((resolve, reject) => {
            this.#requests.set(id, { resolve, reject, action });
            if (timeoutMs) {
                timer = setTimeout(
                    () => this.#fail(new Error(`[engine_session] ${action} timed out after ${timeoutMs} ms`)),
                    timeoutMs,
                );
            }
            this.#child.send({ id, action, input }, (error) => {
                if (error) this.#fail(error);
            });
        }).finally(() => {
            clearTimeout(timer);
            this.#requests.delete(id);
        });
    }

    #fail(error) {
        if (this.#failure) return;
        this.#failure = error;
        this.disconnectStorage();
        for (const { reject } of this.#requests.values()) reject(error);
        this.#child?.kill();
    }

    start() {
        if (this.#failure) return Promise.reject(this.#failure);
        this.#started ??= this.#start();
        return this.#started;
    }

    async #start() {
        await this.connect();
        try {
            await this.#send('start', undefined, STARTUP_TIMEOUT_MS);
            return this;
        } catch (error) {
            this.#fail(error);
            throw error;
        }
    }

    async tick() {
        if (!this.#started) throw new Error('[engine_session] server is not started');
        await this.#started;
        try {
            await this.#send('tick');
            return this;
        } catch (error) {
            this.#fail(error);
            throw error;
        }
    }

    disconnectStorage() {
        this.common.storage._disconnect();
        this.connected = false;
    }

    stop() {
        this.#fail(new Error('[engine_session] stopped'));
        return this;
    }
}

module.exports = { EngineSession };
