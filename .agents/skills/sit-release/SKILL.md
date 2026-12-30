---
name: sit-release
description: Prepare, audit, publish or resume a screeps-integration-tests release. Use for SemVer, changelog verification, GitHub tags and releases, or publishing the tested npm package.
---

# Release screeps-integration-tests

Run from the repository root. Replace `VERSION` with the bare version.
An audit is read-only. For preparation, stop before remote changes. Before
each external write confirm that the user's request covers that operation.

## Establish the baseline

1. Check `git status -sb`, the target commit, remotes and local-only commits.
   Fetch tags and the default branch. Confirm `kvi05/screeps-integration-tests`,
   its branch protections, existing releases and any publish workflows.
   Preserve unrelated edits and use a release branch for required review.
2. Check `npm view screeps-integration-tests versions dist-tags maintainers --json`
   against `https://registry.npmjs.org/`. Check GitHub access and the
   [Trusted Publishing setup](../../../CONTRIBUTING.md#one-time-owner-setup).
   A local npm login is unnecessary for the workflow.
   Never collect credentials in chat.
3. Compare the previous published tag to the candidate with `git log` and
   `git diff`. Include direct commits and nested PRs. Review public exports,
   CLI defaults, engine requirements, config, scenarios and shipped files.
   Explain the SemVer choice. Give migration steps for incompatible changes.

## Prepare and test

- Run `npm version VERSION --no-git-tag-version --ignore-scripts` at the root
  for a new version. Review both root manifests. Leave the private client version alone.
- Move shipped changes from Unreleased to a dated section. Describe final behavior,
  check PR links, leave Unreleased open and update both footer links. Verify the
  README, setup and Viewer guides against the package. Remove stale promises.
- Run `node .agents/skills/sit-release/scripts/check-release.js VERSION`.
  It checks manifests, entry points, headings, links and PR references and
  prints the release body. Review it against the actual diff. For rebased PRs
  without a matching subject verify the PR commit on GitHub.
- Follow [CI](../../../.github/workflows/ci.yml) and [contributor setup](../../../CONTRIBUTING.md).
  Run `npm run check`. Inspect `git status --short -- src/tools/viewer/dist`
  for changed or untracked assets. Resolve any drift, commit the reviewed
  candidate and record its SHA. Check CI for that revision when available.
- From the clean repository root, run `npm pack --ignore-scripts --json --pack-destination TEMP`
  with an absolute temporary destination. The current prepare hook only installs
  Husky and can prefix the JSON with log text. Recheck lifecycle hooks before
  skipping them if the package starts building during packing. Record filename
  and integrity. Expect CLI, exports, Viewer dist and demo bot, excluding
  client sources, caches, secrets and local data. In an empty temporary project
  run `npm init -y` and `npm install --save-dev ARCHIVE` with scripts enabled.
  The archive can be packed with `--ignore-scripts`. Vendor install scripts build
  native modules and the runtime bundle. Startup verifies the pinned engine set
  and applies patches before loading engine roles.
  Run `node REPO/scripts/check-package.js node_modules/screeps-integration-tests --compare-checkout`
  to compare engine inventories and run a direct library smoke test. Then
  run the installed `sit --version` and `sit demo`. Use the same archive for
  `npm publish ARCHIVE --dry-run --registry=https://registry.npmjs.org/`.

## Publish and verify

1. Recheck the SHA, release authorization, remote tags, registry and checks.
   Respect branch protection. Never overwrite an existing version or move a
   public tag. If resuming, verify existing steps and perform only missing ones.
2. Create an annotated tag on the tested commit with
   `git tag -a vVERSION SHA -m "vVERSION"`. Push only that tag with
   `git push origin refs/tags/vVERSION`. Verify its peeled SHA via
   `git ls-remote origin "refs/tags/vVERSION*"`. Require successful push or
   manual CI on the peeled SHA. Verify with
   `gh workflow run publish.yml --ref main -f tag=vVERSION` when authorized.
   Publishing the stable GitHub Release triggers npm publication. Confirm
   authorization for both operations before running
   `gh release create vVERSION --verify-tag --title vVERSION --notes-file NOTES`
   with the reviewed body. Mark prereleases explicitly.
3. Monitor [publish.yml](../../../.github/workflows/publish.yml). Check the
   SHA, CI run, archive digest and `npm` environment before approval. Only
   the release job uses OIDC. Verify npm `dist.integrity` against that run's
   artifact and confirm `latest`. Test gating with
   `npm test -- --runInBand tests/release.test.js`. Dry runs cannot prove OIDC.
4. On a timeout or partial failure, query both services before retrying. A
   release retry that finds identical bytes in npm still checks `latest`.
   Stop on conflicts or missing access. Report commit, checks, links, archive
   integrity and the exact remaining step. Keep the tested archive for resumption.
   Follow [partial release recovery](../../../CONTRIBUTING.md#recover-a-partial-release)
   for existing versions, expired artifacts or historical tags without the workflow.
