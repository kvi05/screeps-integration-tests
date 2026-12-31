'use strict';

const { fork } = require('child_process');
const path = require('path');
const { performance } = require('perf_hooks');
const treeKill = require('tree-kill');

const SAFE_ERRORS = new Set(['worker_spawn', 'worker_error', 'worker_exit', 'worker_protocol', 'callback_error']);

function safeError(code, checkpoint, wallMs) {
    return { status: 'error', error: SAFE_ERRORS.has(code) ? code : 'worker_error', checkpoint, wallMs };
}

function killWindowsTree(pid) {
    return new Promise((resolve) => {
        let finished = false;
        const timer = setTimeout(() => finish(true), 1500);
        function finish(forceFallback) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (forceFallback) {
                try {
                    process.kill(pid, 'SIGKILL');
                } catch {
                    /* already gone */
                }
            }
            resolve();
        }
        try {
            treeKill(pid, 'SIGKILL', (error) => finish(Boolean(error)));
        } catch {
            finish(true);
        }
    });
}

/**
 * Launch one benchmark worker and wait for both its result and process exit.
 * Error output is restricted to fixed codes; worker messages are not copied
 * into error text, which could contain private paths or process details.
 */
async function launchWorker({
    options,
    runDir,
    timeoutMs,
    signal,
    onMessage,
    workerPath = path.join(__dirname, 'worker.js'),
} = {}) {
    if (typeof runDir !== 'string' || !runDir) throw new TypeError('runDir is required');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('timeoutMs must be positive');
    if (signal && typeof signal.addEventListener !== 'function') throw new TypeError('signal must be an AbortSignal');

    const startedAt = performance.now();
    const elapsed = () => performance.now() - startedAt;
    let child;
    try {
        child = fork(workerPath, [], {
            cwd: runDir,
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            execArgv: [
                ...(options?.measureCodeCache ? ['--require', path.join(__dirname, 'codeCacheProbe.js')] : []),
                ...(options?.measureEngineRpc ? ['--require', path.join(__dirname, 'engineRpcProbe.js')] : []),
            ],
            detached: process.platform !== 'win32',
        });
    } catch {
        return safeError('worker_spawn', null, elapsed());
    }

    return new Promise((resolve) => {
        let settled = false;
        let result;
        let hasResult = false;
        let checkpoint = null;
        let failure;
        let killRequested = false;
        let exitObserved = false;
        let killPromise;
        const knownChildren = new Set();
        const timer = setTimeout(() => terminate('timeout'), timeoutMs);

        function cleanup() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            child.removeListener('message', onMessageFromWorker);
            child.removeListener('error', onWorkerError);
            child.removeListener('exit', onExit);
        }

        function finish(value) {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({ ...value, wallMs: elapsed() });
        }

        async function killTree() {
            if (!child.pid) return;
            if (process.platform !== 'win32') {
                try {
                    process.kill(-child.pid, 'SIGKILL');
                } catch {
                    /* already gone */
                }
                return;
            }
            await killWindowsTree(child.pid);
            for (const pid of knownChildren) await killWindowsTree(pid);
        }

        function terminate(status) {
            if (settled || exitObserved || killRequested) return;
            killRequested = true;
            failure = status;
            if (!child.pid) {
                finish(safeError(status, checkpoint, elapsed()));
                return;
            }
            killPromise = killTree();
        }

        function onAbort() {
            terminate('interrupted');
        }

        function onMessageFromWorker(message) {
            if (settled || !message || typeof message !== 'object') return;
            if (message.type === 'benchmark:child') {
                if (Number.isInteger(message.pid) && message.pid > 0) {
                    if (message.active === false) knownChildren.delete(message.pid);
                    else if (message.active === true) knownChildren.add(message.pid);
                }
                return;
            }
            if (killRequested) return;
            if (message.type === 'benchmark:checkpoint') {
                checkpoint = message.checkpoint ?? message.result ?? null;
                return;
            }
            if (message.type === 'benchmark:result') {
                if (hasResult) {
                    terminate('worker_protocol');
                    return;
                }
                hasResult = true;
                result = message.result;
                if (result && result.checkpoint !== undefined) checkpoint = result.checkpoint;
                return;
            }
            try {
                onMessage?.(message);
            } catch {
                terminate('callback_error');
            }
        }

        function onWorkerError() {
            terminate('worker_error');
        }

        async function onExit(code) {
            if (settled) return;
            exitObserved = true;
            if (failure === 'timeout') {
                await killPromise;
                finish({ status: 'timeout', checkpoint });
            } else if (failure === 'interrupted') {
                await killPromise;
                finish({ status: 'interrupted', checkpoint });
            } else if (failure) {
                await killPromise;
                finish(safeError(failure, checkpoint, elapsed()));
            } else if (code === 0 && hasResult) {
                finish({ status: 'ok', result, checkpoint });
            } else {
                await killTree();
                finish(safeError(hasResult || code !== 0 ? 'worker_exit' : 'worker_protocol', checkpoint, elapsed()));
            }
        }

        child.on('message', onMessageFromWorker);
        child.once('error', onWorkerError);
        child.once('exit', onExit);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
        if (!killRequested) {
            try {
                child.send({ type: 'benchmark:start', options }, (error) => {
                    if (error && !settled) {
                        terminate('worker_error');
                    }
                });
            } catch {
                terminate('worker_error');
            }
        }
    });
}

module.exports = { launchWorker };
