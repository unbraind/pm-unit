# Changelog

## 2027.1.2 - 2027-01-02

### Security

- Use a patched glob in the coverage tool ([pm-unit-glob-15](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/chores/pm-unit-glob-15.toon))

## 2027.1.1 - 2027-01-01

### Closed

- Closed: Verify the pm-unit npm trusted publisher and retain the first approved release provenance ([pm-unit-github-2c5788c54ae6-46](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-github-2c5788c54ae6-46.toon))

### Dependencies

- Bump the pm-toolchain group across 1 directory with 3 updates ([#129](https://github.com/unbraind/pm-unit/pull/129))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#127](https://github.com/unbraind/pm-unit/pull/127))
- Bump jscpd ([#130](https://github.com/unbraind/pm-unit/pull/130))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#128](https://github.com/unbraind/pm-unit/pull/128))

## 2026.12.31 - 2026-12-31

### Dependencies

- Bump minimatch from 11.0.12 to 11.0.31 ([#122](https://github.com/unbraind/pm-unit/pull/122))
- Bump the pm-toolchain group with 2 updates ([#121](https://github.com/unbraind/pm-unit/pull/121))

## 2026.12.30 - 2026-12-30

### Added

- Reviewed semantic compatibility declarations ([pm-unit-compatibility](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/features/pm-unit-compatibility.toon)) (recorded late, declared release v2026.11.06)
- unit packet returns as many quantities as fit the token budget ([pm-unit-packet-fits-budget](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/features/pm-unit-packet-fits-budget.toon))

### Fixed

- The coverage gate breaks the daily release on Node 22.19 ([pm-unit-coverage-gate-node-22](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-coverage-gate-node-22.toon))
- Make the first pm-unit session work ([pm-unit-first-use](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-first-use.toon))
- Verify release workflow provenance with pm-ops 2026.12.15 ([pm-unit-github-2c5788c54ae6-92](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-github-2c5788c54ae6-92.toon))
- Keep the published 2026.11.6 changelog section immutable (pm-changelog 2026.12.12 + repaired release tag) ([pm-unit-github-2c5788c54ae6-86](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-github-2c5788c54ae6-86.toon))
- Verify the tag-dispatch Daily Release reconciliation contract ([pm-unit-tag-dispatch-proof](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-tag-dispatch-proof.toon))
- Directory adapter reads unit settings from normalized core settings ([pm-unit-unit-settings-section-70](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-unit-settings-section-70.toon))
- Address deferred Unit review findings ([pm-unit-github-2c5788c54ae6-56](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-github-2c5788c54ae6-56.toon))
- Separate Unit host refusals from package budget tests ([pm-unit-github-2c5788c54ae6-52](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-github-2c5788c54ae6-52.toon))
- Support reviewed semantic mappings and verify provider conformance ([pm-unit-github-2c5788c54ae6-40](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-github-2c5788c54ae6-40.toon))
- Keep the issue sync changelog aligned with its gate ([pm-unit-github-2c5788c54ae6-36](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-github-2c5788c54ae6-36.toon))
- Node 22 revert proof misses TAP UnitRefusal failures ([pm-unit-wasm](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-wasm.toon))

### Security

- Clear the moderate glob advisories in the development dependency graph ([pm-unit-aefa](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/tasks/pm-unit-aefa.toon))

### Other

- Measure release scripts in the coverage gate ([pm-unit-release-script-coverage](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/tasks/pm-unit-release-script-coverage.toon))
- Adopt the released reusable Daily Release caller ([pm-unit-release-caller-rollout](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/tasks/pm-unit-release-caller-rollout.toon)) (recorded late, declared release v2026.11.06)
- Explain every option in the help ([pm-unit-option-help](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/tasks/pm-unit-option-help.toon))
- Merge tracker files of parallel branches without conflicts ([pm-unit-merge-drivers](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/chores/pm-unit-merge-drivers.toon))
- Adopt a Daily Release pin with a fail-closed npm publisher action gate ([pm-unit-publish-action-gate](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/tasks/pm-unit-publish-action-gate.toon))
- Release workflow test pins the pm-ops source structure, not only the caller contract ([pm-unit-release-caller-contract](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/tasks/pm-unit-release-caller-contract.toon))
- Adopt the December pm-toolchain group for gated issue sync ([pm-unit-bdzc](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/chores/pm-unit-bdzc.toon))
- Keep published dependency updates in the generated changelog ([pm-unit-eyz4](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/chores/pm-unit-eyz4.toon))
- Adopt pm-cli 2026.11.22 host-aligned SDK behaviour ([pm-unit-sdk-1122](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/chores/pm-unit-sdk-1122.toon))
- Use the unbrained commit identity ([pm-unit-identity-unbrained](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/chores/pm-unit-identity-unbrained.toon))

### Closed

- Closed: Daily gated issue sync is failing ([pm-unit-github-2c5788c54ae6-63](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-github-2c5788c54ae6-63.toon))
- Closed: Valid 80-digit quantities fail identity conversion and self-comparison due to intermediate overflow ([pm-unit-github-2c5788c54ae6-6](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-github-2c5788c54ae6-6.toon)) (recorded late, declared release v2026.11.06)

### Dependencies

- Bump the pm-toolchain group with 2 updates ([#118](https://github.com/unbraind/pm-unit/pull/118))
- Bump the pm-toolchain group with 2 updates ([#114](https://github.com/unbraind/pm-unit/pull/114))
- Bump the pm-toolchain group with 2 updates ([#110](https://github.com/unbraind/pm-unit/pull/110))
- Bump pm-changelog ([#106](https://github.com/unbraind/pm-unit/pull/106))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#105](https://github.com/unbraind/pm-unit/pull/105))
- Bump the pm-toolchain group with 2 updates ([#104](https://github.com/unbraind/pm-unit/pull/104))
- Bump the dependencies group across 1 directory with 4 updates ([#100](https://github.com/unbraind/pm-unit/pull/100))
- Bump the pm-toolchain group with 2 updates ([#103](https://github.com/unbraind/pm-unit/pull/103))
- Bump the pm-toolchain group with 2 updates ([#101](https://github.com/unbraind/pm-unit/pull/101))
- Bump the pm-toolchain group with 2 updates ([#99](https://github.com/unbraind/pm-unit/pull/99))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#97](https://github.com/unbraind/pm-unit/pull/97))
- Bump the codeql-action group with 2 updates ([#96](https://github.com/unbraind/pm-unit/pull/96))
- Bump the pm-toolchain group across 1 directory with 2 updates ([#89](https://github.com/unbraind/pm-unit/pull/89))
- Bump the dependencies group with 3 updates ([#91](https://github.com/unbraind/pm-unit/pull/91))
- Bump the dependencies group with 2 updates ([#90](https://github.com/unbraind/pm-unit/pull/90))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#76](https://github.com/unbraind/pm-unit/pull/76))
- Bump the pm-toolchain group with 3 updates ([#78](https://github.com/unbraind/pm-unit/pull/78))
- Bump actions/setup-node from 7.1.0 to 7.2.0 ([#77](https://github.com/unbraind/pm-unit/pull/77))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#75](https://github.com/unbraind/pm-unit/pull/75))
- Bump the pm-toolchain group with 2 updates ([#74](https://github.com/unbraind/pm-unit/pull/74))
- Bump the pm-toolchain group with 3 updates ([#72](https://github.com/unbraind/pm-unit/pull/72))
- Bump @unbrained/pm-cli ([#68](https://github.com/unbraind/pm-unit/pull/68))
- Bump the pm-toolchain group across 1 directory with 3 updates ([#64](https://github.com/unbraind/pm-unit/pull/64))
- Bump the dependencies group with 3 updates ([#65](https://github.com/unbraind/pm-unit/pull/65))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml from 2026.11.25 to 2026.11.29 in the pm-github-workflows group ([#61](https://github.com/unbraind/pm-unit/pull/61))
- Bump pm-changelog from 2026.11.27 to 2026.11.30 in the pm-toolchain group ([#60](https://github.com/unbraind/pm-unit/pull/60))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml from 2026.11.22 to 2026.11.27 ([#62](https://github.com/unbraind/pm-unit/pull/62))
- Bump @unbrained/pm-cli from 2026.11.28 to 2026.11.30 in the pm-toolchain group ([#59](https://github.com/unbraind/pm-unit/pull/59))
- Bump the codeql-action group across 1 directory with 2 updates ([#44](https://github.com/unbraind/pm-unit/pull/44))
- Bump cross-spawn from 7.0.6 to 7.1.2 ([#55](https://github.com/unbraind/pm-unit/pull/55))
- Bump eslint from 10.15.0 to 10.16.0 in the dependencies group ([#53](https://github.com/unbraind/pm-unit/pull/53))
- Bump @types/node from 26.6.6 to 26.6.11 in the dependencies group ([#49](https://github.com/unbraind/pm-unit/pull/49))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#45](https://github.com/unbraind/pm-unit/pull/45))
- Bump @babel/parser from 8.1.2 to 8.1.3 in the dependencies group ([#39](https://github.com/unbraind/pm-unit/pull/39))
- Bump unbraind/pm-ops/.github/workflows/daily-release.yml ([#33](https://github.com/unbraind/pm-unit/pull/33))
- Bump unbraind/pm-github/.github/workflows/pm-github-sync.yml ([#34](https://github.com/unbraind/pm-unit/pull/34))
- Bump the codeql-action group with 2 updates ([#32](https://github.com/unbraind/pm-unit/pull/32))
- Bump pm-changelog ([#29](https://github.com/unbraind/pm-unit/pull/29))
- Bump eslint ([#27](https://github.com/unbraind/pm-unit/pull/27))
- Bump @unbrained/pm-cli ([#26](https://github.com/unbraind/pm-unit/pull/26))
- Bump the dependencies group with 2 updates ([#22](https://github.com/unbraind/pm-unit/pull/22))

## 2026.11.6 - 2026-11-06

### Added

- Compare one population across time windows with an explicit window reason ([pm-unit-2h1z](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/features/pm-unit-2h1z.toon))
- Release gates documentation and real-data proof ([pm-unit-quality](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/features/pm-unit-quality.toon))
- Native CAS replay and no-git conformance ([pm-unit-concurrency](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/features/pm-unit-concurrency.toon))
- Exact native quantity ledger and SDK ([pm-unit-ledger](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/features/pm-unit-ledger.toon))
- Reviewed disjoint partition declarations and exact addition ([pm-unit-declarations](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/features/pm-unit-declarations.toon))

### Fixed

- Read the stored budget setting only when no explicit budget is given ([pm-unit-budget](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-budget.toon))
- Refuse sparse arrays longer than the traversal budget before schema validation ([pm-unit-kr3e](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/issues/pm-unit-kr3e.toon))

### Other

- Adopt current pm-cli option contract and toolchain ([pm-unit-toolchain-1114b](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/tasks/pm-unit-toolchain-1114b.toon))
- Apply Fleet CI v2 quick PR and deep tiers ([pm-unit-ci-v2](https://github.com/unbraind/pm-unit/blob/main/.agents/pm/tasks/pm-unit-ci-v2.toon))
