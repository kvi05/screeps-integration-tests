---
name: sit-runner
description: Change Screeps CLI configuration, scenario discovery, worker launch and IPC, timeouts, queue scheduling, cancellation, restarts or process exit status.
---

# SIT Runner

Follow one job through [the CLI](../../../bin/screeps-integration-tests.js),
[the worker](../../../src/runScenario.js) and, for Scenario Manager jobs,
[scenarioRunner.js](../../../src/tools/viewer/scenarioRunner.js). Use the
[run modes guide](../../../docs/RUN-MODES.md) to identify the relevant path.

## Inputs and process boundaries

- Define flags in `src/lib/config/config.js` and parsing rules in `cli.js`.
  Verify config-file and CLI inputs, defaults, help, invalid values and relative
  paths from the config directory. Check environment precedence in the actual
  resolver and worker setup. Preserve the bundled demo's isolation from local
  project config and `BOT_DIST_DIR`. Keep [CONFIG.md](../../../docs/CONFIG.md)
  and `src/tools/help.js` current for their respective options and npm scripts.
- Resolve optimization switches per key at launch. Check config, config env,
  inherited env and explicit resolver overrides. Pass resolved values to both
  Viewer and headless workers, preserving explicit world overrides.
- Separate batch CLI execution from batch jobs launched by the Viewer. Trace
  each fork through message, error, timeout and exit. A typed `viewer:*` message
  may carry a status. Only an untyped `pass`, `fail` or `skip` result completes
  the worker protocol. Settle once, clear timers and flush the final IPC send.
- In the worker, preserve early disposal before interceptor setup and the
  worker-scoped hook for scenarios that rebuild options. Collect totals before
  clearing hooks and reports. A stopped job should finish as `skip`.
- For the Viewer pool, enqueue as pending and announce running at dequeue.
  Repeated Run replaces the same batch job. Run All restarts the suite.
  Stop All and interactive takeover clear pending jobs and stop active workers.
  Pass discovery, launch and process-tree cleanup to `runViewerMode` only in
  the Viewer branch. Test module loading and session isolation in `tests/viewerMode.test.js`.
  Guard against late results, including the case where a child registers after stop.

## Verify the race

Use injected launchers and fake workers to control completion order.
Run `npm test -- --runInBand tests/config.test.js tests/cli.test.js tests/runScenarioWorker.test.js tests/scenarioRunner.test.js`.
Check `npm run test:integration:smoke` and `node bin/screeps-integration-tests.js demo`.
For transport changes also follow [sit-viewer](../sit-viewer/SKILL.md) and check
the server and client agree on status transitions.

The [development tick benchmark](../../../CONTRIBUTING.md#tick-performance-benchmark)
uses a temporary directory per worker and a separate result protocol. A worker
result is complete after successful exit. Test incomplete checkpoints and verify
the process tree and files are gone after timeout or cancellation.
