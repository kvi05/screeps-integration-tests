'use strict';

/**
 * @file Snapshot utilities for CI and programmatic use.
 *
 * Responsibility:
 *   Provides `restoreState` (the unified restore function) and
 *   helpers for reading/validating snapshots outside the viewer.
 *
 * **Available functions:**
 * | Function | Purpose |
 * |---|---|
 * | `restoreState` | Restore world state from a snapshot |
 * | `readSnapshot` | Read and validate a snapshot from a file or object |
 *
 * @example
 * const { readSnapshot, restoreState } = require('screeps-integration-tests/snapshot');
 * const snapshot = readSnapshot('./snapshots/my-snapshot.json');
 *
 * @module screeps-integration-tests/snapshot
 */

const { restoreState } = require('../lib/orchestration/restoreState');
const { readSnapshot } = require('../lib/orchestration/readSnapshot');

module.exports = { restoreState, readSnapshot };
