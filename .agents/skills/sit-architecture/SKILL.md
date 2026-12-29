---
name: sit-architecture
description: Design or review cross-layer changes in screeps-integration-tests. Use for dependency direction, cycles, interface ownership, shared types or package exports.
---

# SIT Architecture

Start with [AGENTS.md](../../../AGENTS.md) and the [layer map](../../../docs/INTEGRATION-TESTS.md).
Work from the repository root. Read only the specialist skills touched by the change.

## Trace a boundary

1. Trace one real request from its entry point to its effect and back. Identify who
   owns the decision, who performs I/O and who disposes resources on failure.
   Inspect both sides of callbacks, including lazy `require` calls and worker messages.
2. Keep the decision in the owning layer. Specify the smallest capability the caller
   needs, including sync/async behavior, missing values, errors and lifetime. Use a
   function or JSDoc object. Reuse shared contracts in `src/lib/types.js`.
3. Wire implementations in the relevant factory or entry point. For example, a new
   pause control belongs in a `TickInterceptor` supplied by the worker. The world
   should never import the Viewer or send IPC. Access storage through `StorageAdapter`.
4. Check for back edges via index files, package self-imports and helpers. In
   `src/lib` keep runtime dependencies on `bin`, `src/tools`, `src/public` and
   the root facade `src/index.js` out.
   Distinguish JSDoc type references from executable imports. Resolve a cycle by
   moving ownership or injecting a capability. A delayed import can still form a cycle.

Optimization switches resolve at the launch boundary and pass explicitly to
world and runtime owners. Preserve per-key overrides and distinguish requested
settings from effective behavior.

## Verify the contract

- Run `npm test -- --runInBand tests/architecture.test.js`. Follow the reported
  import sites through the chain. The [static check](../../../docs/INTEGRATION-TESTS.md#dependency-checks)
  follows literal `require()` calls, including lazy ones. Trace computed paths
  and loader aliases manually. Cover rule changes with a small graph in the suite.
- For public changes follow [CONTRIBUTING.md](../../../CONTRIBUTING.md). Trace the
  implementation through `src/index.js` or a thin `src/public` facade to the root
  exports map. Exercise the consumer's package import and update the
  [API reference](../../../docs/API-REFERENCE.md). Keep internal helpers private.
- Test the caller with a fake, including one failure. Exercise the real adapter in
  a scenario. For a boundary spanning UI and headless modes, run both paths.
  Run `npm run check` before shipping.
- For reviews, report each concrete violating edge with file locations, observable
  impact, the smallest correction and the test that would catch a recurrence.
  Separate existing debt from regressions introduced by the diff.
