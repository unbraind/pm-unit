# Candidate review status

The package exposes reviewed disjoint partitions and semantic compatibility mappings through its CLI and typed SDK.

The package tracker retains these release boundaries:

- `pm-unit-native-cursor` tracks producer-owned continuation. At the supported host floor of 2026.11.24, the SDK validates native cursors before extension dispatch and supports host collection cursors. The package `--cursor` handles producer continuation. The package `--budget` keeps receipt fitting and measured refusals in Unit. The final renderer refuses host compaction and final envelopes above 32 KiB.
- `pm-unit-providers` covers directory clients and caller-injected, owner-scoped native SDK clients. The same no-Git conformance cases check simultaneous creation of the same fresh ID, replay, concurrent guarded updates and stale revisions. Missing atomicity or explicit authorization and selected-owner snapshot denials produce `backend_unsupported`. Existing SDK ports can omit the two new assertions under the original authorized native-port contract. Certification of additional backends is tracked in pm-cli #1399, #1587 and #1588.
- `pm-unit-compatibility` covers directional and symmetric mappings of two pinned operands in the same subject, dimension, population and window. General unit expressions and weighted ratio aggregation have separate tracker items.

The main-only release caller requires `PM_RELEASE_APPROVED` to equal `true`. The npm owner still needs to verify the trusted publisher and retain the first approved publication receipt. See [the release handoff](release-caller-rollout.md).
