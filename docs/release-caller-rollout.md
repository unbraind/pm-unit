# Pinned Daily Release rollout

This package delegates release execution to pm-ops v2026.11.22 at
`1d9f9daba721f2cb8bec4aef69ca54402b08350e`. The package uses the matching
released pm-ops validator and explicitly permits empty changelog sections in
generation, checking and release notes. Dependabot covers the SHA through its
root github-actions ecosystem.

Package-owned inputs: `{"reconcile-only":"${{ (github.event_name == 'schedule' && github.event.schedule == '41 * * * *') || inputs.retire-unpublished == true }}","retire-unpublished":"${{ github.event_name == 'workflow_dispatch' && inputs.retire-unpublished == true }}","release-enabled":"${{ github.ref == 'refs/heads/main' && vars.PM_RELEASE_APPROVED == 'true' }}","node-version":"22.19.0"}`. Existing daily schedules
are retained, with canonical hourly reconciliation where scheduled releases exist.

Cross-repository npm OIDC was proven by the merged pm-jira pilot in
[run 43639146392](https://github.com/unbraind/pm-jira/actions/runs/43639146392),
as recorded on [pm-ops #272](https://github.com/unbraind/pm-ops/issues/272#issuecomment-6884325024).
For pm-unit, run 45436158753 uploaded a verified candidate and stopped at the npm identity preflight. The artifact listing recorded SHA-256 `e7b7492c264c6aaa6714862be282afe0694a5ed81a7fc47fbaa2b02ffa7cb93b` for its archive. As of 2026-11-29, registry version 2026.11.6 has no provenance entry. [Failed preflight](https://github.com/unbraind/pm-unit/actions/runs/45436158753/job/138602521644)

The package owner must verify or configure the GitHub Actions trusted publisher for `unbraind/pm-unit` and its calling workflow `release.yml`, select the `npm publish` action, and confirm main publication approval when ready. Retain the next approved run, candidate digest, published integrity, release commit, registry provenance and recovery outcome. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

The package binds the workflow SHA to the installed planner bytes with an independently verified digest before it exercises the pinned release planner with queued checks, failed preparation, a missing archive, a changed package and an ambiguous publication attempt. A verified registry result permits recovery using the original candidate.

Tracking: [pm-unit-release](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/epics/pm-unit-release.toon)
