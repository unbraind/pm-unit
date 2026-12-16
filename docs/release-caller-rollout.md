# Pinned Daily Release rollout

The package delegates release execution to the pm-ops commit named by the SHA and
tag in `.github/workflows/release.yml`. Dependabot updates the workflow pin through
its root GitHub Actions ecosystem. The npm dependency in `package.json` selects
the released validator used by local gates. Changelog generation, checking and
release notes all permit empty release sections.

The daily and hourly schedules and the explicit retirement opt-in are unchanged.
The caller uses Node 22.19.0 and requires `PM_RELEASE_APPROVED == 'true'` on main
and on release tag refs. The optional string dispatch input `publication-commit`
has no default and is not passed through the reusable job's `with` block.
The current pinned workflow's release jobs still require main. When the workflow
pin separately moves to a version with tag continuation, the reusable workflow
will verify the bot actor, protected merge SHA, and live tag before publication.

Cross-repository npm OIDC was proven by the merged pm-jira pilot in
[run 43639146392](https://github.com/unbraind/pm-jira/actions/runs/43639146392),
as recorded on [pm-ops #272](https://github.com/unbraind/pm-ops/issues/272#issuecomment-6884325024).
For pm-unit, run 45436158753 uploaded a verified candidate and stopped at the npm identity preflight. The artifact listing recorded SHA-256 `e7b7492c264c6aaa6714862be282afe0694a5ed81a7fc47fbaa2b02ffa7cb93b` for its archive. As of 2026-11-29, registry version 2026.11.6 has no provenance entry. [Failed preflight](https://github.com/unbraind/pm-unit/actions/runs/45436158753/job/138602521644)

The package owner must verify or configure the GitHub Actions trusted publisher for `unbraind/pm-unit` and its calling workflow `release.yml`, select the `npm publish` action, and confirm main publication approval when ready. Retain the next approved run, candidate digest, published integrity, release commit, registry provenance and recovery outcome. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

The suite exercises the packaged planner contract with synthetic release evidence. GitHub Actions also fetches the caller’s exact canonical pm-ops tag over public Git into a temporary repository and requires the workflow-source checks. A missing tag, a tag/SHA mismatch, or a failed source assertion fails CI. The release attestation gate verifies canonical caller provenance.

Before going offline, use Node.js 22.19.0 or newer and run `npm ci` to install the development dependencies. If they are already installed from the current lockfile, reuse them. Preload the canonical pm-ops tag while online. The tag comes from the comment beside the caller’s workflow pin.

```sh
TOOLS_GIT_DIR=$(mktemp -d)
git init --bare "$TOOLS_GIT_DIR"
git --git-dir="$TOOLS_GIT_DIR" remote add origin https://github.com/unbraind/pm-ops.git
tag=$(awk '/uses: unbraind\/pm-ops\/\.github\/workflows\/daily-release\.yml@/ { print $NF }' .github/workflows/release.yml)
git --git-dir="$TOOLS_GIT_DIR" fetch --no-tags --depth=1 origin "refs/tags/${tag:?missing canonical tag}:refs/tags/$tag"
```

In the same shell, run the exact-source test offline. Set `TOOLS_GIT_DIR` to an existing preloaded bare repository to reuse it in another shell.

```sh
PM_UNIT_RELEASE_TOOLS="${TOOLS_GIT_DIR:?set this to a preloaded bare pm-ops repository}" PM_OPS_OFFLINE=1 node --test --test-concurrency=1 test/release-workflow.test.ts
```

The check uses the same local Git store for the tag and for the callee YAML that pm-ops may need to inspect. It verifies the workflow SHA and Git blob IDs, exercises the selected TypeScript planner’s recovery contract, and launches the configured adapter with the `probe` argument. It checks the pinned Ubuntu job’s approval guard, environment and runtime entry point. The reconciliation and release jobs must install the caller's Node version before running the adapter. The probe, verification and checkout require an executing Bash shell.

The archived candidate uses evaluated daily inputs. The recovery probe uses hourly inputs with only `reconcile-only` changed. Queued, running and failed checks must block the probe. An empty candidate discovery emits `pending=false`, which allows daily preparation on approved main. Hourly recovery depends only on reconciliation. On green evidence the probe emits the archived receipt, artifact and run IDs, and the PR merge SHA. The check follows these outputs through artifact download, verification and merged checkout. Separate executions verify that the adapter propagates both a planner error and a replacement recover decision. The probe runs in a temporary directory with synthetic read-only responses and fixture credentials.

The release job checks out the caller in the workspace and installs the archived tools using the version returned by reconciliation. The tests execute the pinned adapter in `verify` mode with the downloaded candidate manifest, release notes, and package. They vary each file, the observed main SHA, and the trigger SHA independently. Verification must refuse each mismatch. For an admitted candidate, the publisher takes its provenance signer from the verification output, which identifies the executing workflow commit.

Tracking: [pm-unit-release](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/epics/pm-unit-release.toon)
