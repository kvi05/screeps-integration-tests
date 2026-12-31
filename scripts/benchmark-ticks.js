#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { resolveOptimizations } = require('../src/lib/config/optimizations');
const { IDS } = require('./benchmark/workloads');
const { runSeries } = require('./benchmark/series');

const PROFILES = [
    'baseline',
    'cold',
    'engine',
    'headless',
    'metrics',
    'viewer',
    'suite',
    'event-logs',
    'room-observations',
    'viewer-objects',
    'viewer-sse',
    'code-cache',
    'engine-rpc',
    'engine-in-process',
    'room-guard',
];
const strings = [
    'profile',
    'runs',
    'warmup',
    'ticks',
    'timeout-ms',
    'timing',
    'metrics-every',
    'jobs',
    'scenarios',
    'bundle',
    'candidate',
    'output',
];
const FLAGS = {
    ...Object.fromEntries(strings.map((name) => [name, { type: 'string' }])),
    workload: { type: 'string', multiple: true },
    quick: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
};

const HELP = `Usage: node scripts/benchmark-ticks.js [options]

  --profile <id>       ${PROFILES.join(', ')} (default: baseline)
                       event-logs compares hget and hmget in fresh headless workers.
                       room-observations compares batched room reads with legacy reads.
                       viewer-objects pairs Viewer shared object reads off/on.
                       viewer-sse pairs SSE serialization off/on for 0, 1 and 3 clients.
                       code-cache pairs active-code caching off/on and forces engineRpcV8 off.
                       engine-rpc pairs JSON/V8 framing with code cache off.
                       engine-in-process pairs the process layout with all other optimizations off.
                       room-guard pairs concurrent accessible-room reads and full headless ticks.
  --workload <id>      Repeat for multiple workloads. Choices:
                       ${IDS.join(', ')}
  --quick              1 run per variant, 3 warmup ticks, 8 measured ticks
  --runs <n>           Fresh runs per variant (default: 5)
  --warmup <n>         Warmup ticks after the separately timed first tick (default: 50)
  --ticks <n>          Measured ticks (default: 500)
  --timing <mode>      detailed (default) or throughput
  --metrics-every <n>  Room and bot sampling interval for metrics profile (default: 1)
  --jobs <n>           Concurrent workers for suite profile (default: 1)
  --scenarios <n>      Fresh worlds per suite run (default: 4)
  --timeout-ms <n>     Worker timeout (default: 300000)
  --bundle <file>      Local self-contained JavaScript main module
  --candidate <dir>    Compare an installed checkout in alternating A/B order.
                       Select a profile other than baseline for this comparison.
  --output <file>      Write JSON to a new file (default: stdout)
  --help, -h           Show this help

  Set SIT_OPT_* environment variables to 0 or 1 to request optimizations.
  See docs/CONFIG.md for the available settings.
`;

function parseOptions(args, env = process.env) {
    const { values } = parseArgs({ args, options: FLAGS });
    if (values.help) return { help: true };

    function integer(name, fallback, min, max = 2147483647) {
        if (values[name] === undefined) return fallback;
        const value = Number(values[name]);
        if (!/^\d+$/.test(values[name]) || value < min || value > max) {
            throw new Error(`--${name} must be an integer from ${min} to ${max}`);
        }
        return value;
    }

    const profile = values.profile ?? 'baseline';
    if (!PROFILES.includes(profile)) throw new Error(`--profile must be one of ${PROFILES.join(', ')}`);
    const defaultWorkload = profile === 'metrics' || profile === 'suite' ? 'simple-25rooms' : 'simple-1room';
    const workloads =
        values.workload ??
        (profile === 'code-cache'
            ? ['code-cache-small', 'code-cache-large', 'code-cache-multi']
            : profile === 'engine-rpc'
              ? ['rpc-v8-small', 'rpc-v8-dense']
              : profile === 'viewer-objects'
                ? ['viewer-100objects-1room', 'simple-25rooms']
                : ['baseline', 'event-logs', 'room-observations', 'viewer-sse', 'engine-in-process'].includes(profile)
                  ? ['simple-1room', 'simple-25rooms']
                  : [defaultWorkload]);
    if (!workloads.every((id) => IDS.includes(id))) throw new Error(`--workload must be one of ${IDS.join(', ')}`);
    if (profile === 'baseline' && values.candidate) throw new Error('--candidate requires a specific profile');
    if (
        [
            'event-logs',
            'room-observations',
            'viewer-objects',
            'viewer-sse',
            'code-cache',
            'engine-rpc',
            'engine-in-process',
            'room-guard',
        ].includes(profile) &&
        values.candidate
    ) {
        throw new Error(`${profile} compares flags in one checkout`);
    }
    if (
        !['suite', 'engine-in-process'].includes(profile) &&
        (values.jobs !== undefined || values.scenarios !== undefined)
    ) {
        throw new Error('--jobs and --scenarios require --profile suite or engine-in-process');
    }
    if (profile !== 'metrics' && values['metrics-every'] !== undefined)
        throw new Error('--metrics-every requires --profile metrics');
    if (profile === 'cold' && (values.warmup !== undefined || values.ticks !== undefined)) {
        throw new Error('The cold profile runs exactly one tick');
    }
    const timing = values.timing ?? 'detailed';
    if (!['detailed', 'throughput'].includes(timing)) throw new Error('--timing must be detailed or throughput');

    return {
        profile,
        workloads: [...new Set(workloads)],
        runs: integer('runs', values.quick ? 1 : 5, 1, 1000),
        warmup: integer('warmup', profile === 'cold' ? 0 : values.quick ? 3 : 50, 0),
        ticks: integer('ticks', profile === 'cold' ? 0 : values.quick ? 8 : 500, 1),
        timeoutMs: integer('timeout-ms', 300000, 1),
        timing,
        metricsEvery: profile === 'metrics' ? integer('metrics-every', 1, 1) : 0,
        jobs: integer('jobs', 1, 1, 1024),
        scenarios: ['suite', 'engine-in-process'].includes(profile) ? integer('scenarios', 4, 1, 1000) : 1,
        candidate: values.candidate ? path.resolve(values.candidate) : undefined,
        bundlePath: values.bundle ? path.resolve(values.bundle) : undefined,
        output: values.output ? path.resolve(values.output) : undefined,
        optimizations: resolveOptimizations(undefined, env),
    };
}

async function main(args) {
    const options = parseOptions(args);
    if (options.help) {
        process.stdout.write(HELP);
        return;
    }
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    let output;
    try {
        if (options.bundlePath && !(await fs.stat(options.bundlePath).catch(() => null))?.isFile()) {
            throw new Error('--bundle must be a readable JavaScript file');
        }
        if (options.output) {
            output = await fs.open(options.output, 'wx').catch(() => {
                throw new Error('--output must refer to a new file in an existing writable directory');
            });
        }
        const result = await runSeries(options, controller.signal, (line) => process.stderr.write(`${line}\n`));
        const json = `${JSON.stringify(result, null, 2)}\n`;
        if (output) await output.writeFile(json);
        else process.stdout.write(json);
        process.exitCode = result.interrupted ? 130 : result.runs.every(({ status }) => status === 'ok') ? 0 : 1;
    } finally {
        await output?.close();
        process.removeListener('SIGINT', interrupt);
        process.removeListener('SIGTERM', interrupt);
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).catch((error) => {
        process.stderr.write(`[benchmark] ${error.message}\n`);
        process.exitCode = 1;
    });
}

module.exports = { parseOptions };
