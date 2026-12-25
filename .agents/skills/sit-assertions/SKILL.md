---
name: sit-assertions
description: Add bot assertions or change MetricsReport queries, CSV exports, MetricsAssert thresholds and MetricsRegression comparisons on collected reports.
---

# SIT Assertions

Start in [assertions](../../../src/lib/assertions) and the [API reference](../../../docs/API-REFERENCE.md).
Reproduce the behavior with a small report or a `MetricsReport` built using
`append(entityType, entityId, tick, values)`. Avoid requiring a running server.

## Choose the consumer

- Put behavior checks over a world report in `assertions.js`. For metric checks
  use `MetricsAssert`. Assert the right entity has samples before comparing.
  Include the entity, metric, expected bound and observed value in failures.
  Distinguish the latest value from a threshold reached at any tick.
- Keep series, aggregation and CSV formatting in `metricsReport.js`. Numeric
  queries filter non-finite values. Empty sums return zero, an empty average
  is undefined and delta needs two numeric samples. For rate use elapsed
  ticks. For example, 10 at tick 2 and 16 at tick 5 yield a rate of 2.
- Scalar fields flatten automatically. Give nested data explicit mapping and
  test the output keys and escaping. Follow `creepsByRole` for an existing case.
- `MetricsRegression.compare` returns a result object. Apply the same inclusive
  tick window and aggregator to both series. Check direction and both tolerance
  bounds. Either accepted bound suffices. Cover zero baseline, missing aggregate,
  exact threshold and values just outside it. Check `passed` and numeric diagnostics.

## Verify the public surface

Use the matching facade in `src/public` and its package export. For collection
issues follow [sit-observers](../sit-observers/SKILL.md).
Run `npm test -- --runInBand tests/assertions.test.js tests/metricsReport.test.js tests/metricAssertions.test.js tests/metricRegression.test.js`
and `npm run test:integration -- --only metrics-regression`. Keep a failing
example alongside a passing one so a vacuous assertion cannot pass review.
