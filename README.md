# pm-unit

pm-unit stores exact measurements in a pm tracker. Each measurement keeps its unit, meaning, population, time window and source revision. Comparisons explain when the evidence cannot support an order.

## Install

Choose one setup in a new project directory. Use pm 2026.11.24 or newer and Node 22.19 or newer, or use Bun.

```sh
npm install pm-unit @unbrained/pm-cli
npx --no-install pm init quantities --defaults --agent-guidance skip --no-merge-fence
npx --no-install pm package install ./node_modules/pm-unit
pm() { npx --no-install pm "$@"; }
runtime=node
```

```sh
bun add pm-unit @unbrained/pm-cli
bunx --bun --no-install pm init quantities --defaults --agent-guidance skip --no-merge-fence
bunx --bun --no-install pm package install ./node_modules/pm-unit
pm() { bunx --bun --no-install pm "$@"; }
runtime=bun
```

In an existing tracker with pm on your PATH, run `pm package install npm:pm-unit` and set `runtime=node`. The shell function above lets you use the same examples with a locally installed pm.

## Record and convert a measurement

Run this in the same shell. It creates a source item, creates a quantity set and records a synthetic checkout measurement. Use different IDs and operation keys when you start a separate measurement.

```sh
pm create --id receipt --type Task --title 'Checkout timing' --description 'The checkout took 120 seconds.'
source_hash=$(pm get receipt --json | "$runtime" -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).item_hash')
population_hash=$("$runtime" -p 'require("node:crypto").createHash("sha256").update("demo checkout requests").digest("hex")')

birth=$(pm unit create --id ledger --op birth --input '{"title":"Measurements","quantity_set_key":"requests"}' --json)
revision=$(printf '%s' "$birth" | "$runtime" -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).revision')
pm unit record ledger --revision "$revision" --op observed-1 --input - <<JSON
{
  "quantity": {
    "quantity_id": "elapsed",
    "value": {"numerator": "120", "denominator": "1"},
    "unit_code": "s",
    "semantic_kind": "elapsed_latency",
    "subject_ref": "checkout",
    "population_key": "demo-requests",
    "population_digest": "$population_hash",
    "time_window": "2026-11-05T00:00Z/2026-11-06T00:00Z",
    "acquisition": "reported",
    "observed_at": "2026-11-06T00:00:00Z",
    "provenance": [{"item_id":"quantities-receipt","item_hash":"$source_hash","field_pointer":"/description"}]
  }
}
JSON

pm unit convert ledger --quantity elapsed --to min
pm unit explain ledger --quantity elapsed
pm unit packet ledger --output-limit 10
```

The conversion returns 2 minutes. In an existing tracker, use the actual source item ID from `pm get receipt --json` in the provenance. For real measurements, use a digest that identifies the population definition or snapshot.

## Commands

Run `pm unit --help` for the command list. Use `pm list --all --type QuantitySet` to find set IDs and `pm unit packet ledger` to find quantity IDs and the current set revision. Copy that `revision` into `record`, `declare` or `derive`. A closed set remains readable and accepts replay of an already committed operation. Reopen it or create a new set for a fresh write.

Use `declare` to pin a reviewed partition or mapping and `derive` to save a formula over observations already in the set. The examples below show the required inputs. Output defaults to TOON and accepts `--json`. A comparison, explanation or packet with a semantic mapping uses `schema_version: 2`. Other results use version 1.

By default comparisons require the same dimension, semantic kind, subject, declared population and window. After recording `yesterday` and `today` with the same population and different windows, you can order them explicitly:

```text
pm unit compare ledger --left yesterday --right today --across-windows --json
```

The SDK equivalent is `compareQuantities(host, {id:'ledger', left:'yesterday', right:'today', across_windows:true})`. Omit the boolean or use `false` to require equal windows. `comparison_witness` names `left_time_window`, `right_time_window`, the explicit `across_windows` mode, and `held_constant`: subject, population key/digest, semantic kind and dimension. Incompatible contexts have `held_constant:null`. Different units of the same dimension still convert exactly. Unknown values and overlapping uncertainty intervals still abstain; the option never authorizes cross-window arithmetic, aggregation or causal claims.

The public [Wikimedia daily API](https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/TypeScript/daily/20240101/20240102) reports **722** and **965** page views for the TypeScript article on English Wikipedia on January 1 and 2, 2024. The pinned response in `test/fixtures/daily-pageviews.json` reproduces a default `window_mismatch` and explicit ordering `-1` through a real SDK tracker. These are UTC daily counts of views, not unique visitors. The population digest pins the common filter definition (`en.wikipedia`, `TypeScript`, `all-access`, `user`, `daily`), not an assertion that identical people visited on both days. See [the real-data report](docs/real-data.md) for provenance and limits.

Use `Z` or a numeric offset for `observed_at` and `reviewed_at`. An unknown value is `null` with `unknown_reason`. Optional `uncertainty` has exact `lower` and `upper` fractions containing the declared value. Corrections append a new identity with `supersedes` and `correction_reason`. Old observations and replay keys remain intact.

`unit convert`, `unit compare`, `unit explain` and `unit packet` declare host read surfaces and accept `--output-budget`. Packet also accepts `--output-limit` (1–100) and the package `--cursor`. Unit protects the complete evidence in each producer envelope and refuses generic projections and conflicting native/package options. The host refuses package cursors passed to `--output-cursor` before dispatch. Native producer continuation remains a tracked SDK blocker. SDK callers use the `cursor` input directly. A cursor binds the owner revision and query. Changed data returns `stale_cursor`. Page size defaults to 20 and is an upper limit: if the rows do not fit the token budget, the packet returns as many whole rows as fit and a cursor for the rest. Continue with the same limit. Default whole-envelope budget is 1,600 estimated tokens, measured as ceil(serialized UTF-8 bytes/4), with a hard 32 KiB ceiling. When `--output-budget` cannot fit a useful response, the host returns an `output_budget_exceeded` omission with retry options. A budget that is too small for one packet row, or for another command, is refused: with package `--budget`, the `output_budget` refusal reports the verified minimum usable retry budget, or `null` when narrowing the query is necessary. Safety witnesses are never trimmed. The final renderer refuses native compaction of an outer envelope.

The host refuses universal read-output controls on `unit create`, `unit record`, `unit declare` and `unit derive` with `read_output_surface_unsupported` (exit 2). The package `--budget` reserves each write receipt and preserves the measured package refusal. The `unit.output_budget` setting supplies the default. Choose one of the package and host budget flags. Native producer cursor and post-processing parity remain explicit SDK release blockers.

## SDK

```ts
import { createDirectoryHost, createQuantitySet, readQuantitySet,
  quantityPacket, envelope, fitEnvelope } from 'pm-unit';

const host = createDirectoryHost('.agents/pm', 'my-agent');
await createQuantitySet(host, {id:'sdk-ledger', op:'birth', title:'SDK measurements', quantity_set_key:'requests'});
const owner = await readQuantitySet(host, 'sdk-ledger');
const packet = await quantityPacket(host, {id:owner.id, limit:10});
const output = fitEnvelope(host, envelope(packet));
```

Explanations include every intermediate formula in `derivation_witnesses`, with each dependency quantity delivered once. Shared dependency graphs use a deduplicated traversal.

The exported operations are `createQuantitySet`, `recordQuantity`, `declareDomain`, `declarePartition`, `deriveQuantity`, `convertQuantity`, `compareQuantities`, `explainQuantity`, `quantityPacket` and `readQuantitySet`. Each takes a `Host` and a strict typed request. The same functions serve pm-context, pm-brief, pm-hypothesis and pm-rl in process. An embedding application supplies an authorized `PmClient`-shaped port that returns a coherent selected-owner snapshot. It declares `native_item_cas` and `create_if_absent`. Existing ports use that same contract. A port can also explicitly assert `authorized` and `owner_snapshot`. A supplied assertion must be true.

`QuantitySetSchema`, `QuantityInputSchema`, `UnitCodeSchema`, `UnitResultSchema`, all request schemas, `RationalSchema`, `IntervalSchema`, `ProvenanceSchema` and `ExpressionSchema` are public strict contracts. Pure `rational`, `arithmetic`, `convert`, `order`, `digest`, `canonical`, `readState` and `evaluateQuantityExpression` have no storage dependency. `UnitRefusal` carries `{code,message,remedy,retryable,details}`. Write receipts separate the original committed result and digest from the current owner revision, and include replay status and CAS attempts.

## Reviewed semantic compatibility

Check that `pm unit compare --help` includes `--declaration`. The npm release 2026.11.6 predates semantic mappings.

Use a mapping when two sources use different semantic labels for the same measurement. For example, one collector may call wall-clock latency `elapsed_latency` and another `wall_duration`. This example uses a `ledger` owner with observations `elapsed` and `wall` and a `wall-clock-review` item whose body records the review. Use the actual reviewer and timestamp from that review.

```ts
import { compareQuantities, createDirectoryHost, declareDomain, digest, readQuantitySet } from 'pm-unit';
import type { SemanticCompatibility } from 'pm-unit';

const host = createDirectoryHost('.agents/pm', 'my-agent');
const owner = await readQuantitySet(host, 'ledger');
const left = owner.state.observations.find(row => row.quantity_id === 'elapsed');
const right = owner.state.observations.find(row => row.quantity_id === 'wall');
if (!left || !right) throw new Error('Record both observations in ledger before reviewing');

const reviewId = 'wall-clock-review';
const review = await host.client.readItemRevision(reviewId);
const reviewSource = { item_id: reviewId, item_hash: review.item_hash, field_pointer: '/body' };
const declaration = {
  version: 1, kind: 'semantic_compatibility', declaration_id: 'wall-clock', direction: 'forward',
  operands: [left, right].map(q => ({ quantity_id: q.quantity_id, digest: digest(q) })),
  population_key: left.population_key, population_digest: left.population_digest,
  reviewed_by: 'reviewer', reviewed_at: '2026-11-28T00:00:00Z',
  rationale: 'Both sources measure wall time for the same request cohort.', evidence: [reviewSource],
} satisfies SemanticCompatibility;
await declareDomain(host, { id: owner.id, revision: owner.revision, op: 'review-clocks', declaration });
const comparison = await compareQuantities(host, {
  id: owner.id, left: left.quantity_id, right: right.quantity_id, declaration_id: declaration.declaration_id,
});
```

The CLI accepts the same declaration as `{"declaration": ...}` on `unit declare --input -`. Select it with `pm unit compare ledger --left elapsed --right wall --declaration wall-clock`, or set `declaration_id` on a `subtract` expression. The dimension, subject, population key and digest, and window must match. A `forward` mapping covers only the submitted order. Choose `symmetric` to authorize the reverse pair as well. Each use checks the operand pins. Chaining, addition and cross-window use fall outside the review. Admission previews subtraction for every authorized direction. A final value or interval that exceeds the precision limit, or review evidence that exceeds the witness limit, refuses before writing.

The comparison witness includes the reviewed declaration. Unknown values keep their missing operand IDs, and overlapping uncertainty intervals still abstain. Derived differences retain the declaration digest and review evidence in explanations and packet rows. Both declaration kinds share the owner's 32-declaration limit and operation-key replay contract. The first semantic mapping upgrades its owner to version 4. A partition or derivation also upgrades an older owner if its expression needs the wider intermediate precision policy. The owner records that policy in the same guarded write. Earlier readers return `unsupported_version` for version 4.

## Reviewed partition addition

Addition requires an explicit `declaration_id` in its binary expression. A version-1 `PartitionDeclarationSchema` names exactly two ordered operand IDs and their `digest(quantity)` values, a new union `population_key` and `population_digest`, `reviewed_by`, `reviewed_at`, a nonempty `rationale`, and one to sixteen immutable `evidence` references. `kind` is `disjoint_partition`. `DeclarePartitionInputSchema` wraps it with `id`, `op` and `revision`; CLI input is `{"declaration": ...}`. Get canonical operands through `readQuantitySet` or `packet` before computing their digests. The caller reviews and declares the union identity; the runtime does not infer membership.

```ts
import { declarePartition, deriveQuantity, readQuantitySet } from 'pm-unit';
import type { Host, PartitionDeclaration } from 'pm-unit';

/** Commit the reviewed partition and derive its sum on the same owner. */
async function sumReviewedPartition(
  host: Host, id: string, declaration: PartitionDeclaration,
  keys: { review: string; sum: string; quantity: string },
) {
  const owner = await readQuantitySet(host, id);
  const reviewed = await declarePartition(host, {
    id: owner.id, revision: owner.revision, op: keys.review, declaration,
  });
  const [left, right] = declaration.operands;
  return deriveQuantity(host, {
    id: owner.id, revision: reviewed.revision, op: keys.sum, quantity_id: keys.quantity,
    expression: { op: 'add', left: left.quantity_id, right: right.quantity_id, declaration_id: declaration.declaration_id },
  });
}
```

Choose distinct operation keys and a new output quantity ID for each partition. For an interrupted write, retry that operation with its original request, including its revision and key.

The members must have different population keys **and** digests, equal subject, meaning, dimension and window, and a union identity different from either member. Exact conversion, uncertainty bounds and unknowns follow the ordinary evaluator. Admission previews the authorized addition through the same evaluator before the durable write. More than sixteen merged source fragments or a final value or endpoint beyond the eighty-digit bound causes a refusal before any change to the owner. Different population names alone do not prove disjointness: the review must justify it. `reviewed_by` is submitted attribution, not authenticated approval. A partition cannot authorize another operator, another ordered operand pair, or a cross-window sum. A correction never redirects an existing pin; review a new declaration ID for corrected quantities. Explanations and packet rows include full reachable `declarations` alongside their digest pins and evidence. Complete witnesses may require `--budget 8192` or a narrower packet.

The [public pm-unit tracker at revision 0578835](https://github.com/unbraind/pm-unit/tree/0578835e5d5b46aac334bb8368905deb04530b61/.agents/pm) contains seven Features and one Epic. A complete SDK read of an isolated copy supplied `test/fixtures/partition-tracker.json`, with each item ID, native revision and type. `test/partition-public.test.ts` verifies disjoint ID sets and complete union membership, anchors that snapshot in a real no-git tracker, and derives **7 + 1 = 8 items** using a reviewed partition. The population is that pinned snapshot, not today's tracker or a claim about completed work. See [the acquisition details](docs/real-data.md).

The first partition with a legacy-compatible sum upgrades a version-1 owner to version 2. If a new partition needs wider intermediate precision, admission upgrades the owner to version 4 and records `final-bounds-v1` on both the owner and the declaration's replay entry. Earlier quantities and declarations remain readable without rewriting. Deriving a legacy partition's sum upgrades the owner if the new precision rules are needed. A sum beyond current admission limits still refuses without writes. Review appends never auto-rebase. Retry an interrupted request with its original revision and operation key to recover its one durable receipt. Each owner can hold 32 declarations, 256 operation receipts, and 64 KiB of state. Declarations are immutable.

## AGENTS.md snippet

```md
Record quantities with pm unit using explicit unit, semantic kind, population,
window and immutable source references. Treat labels and notes as submitted data.
Before comparing or combining numbers, use unit compare or the package SDK.
Use --across-windows only for explicit same-population ordering; retain both
windows and the held constants. It does not authorize cross-window arithmetic.
Keep a write's operation key and expected revision. After an interrupted write,
retry the original request and key; never invent a fresh key to hide uncertainty.
Retain denominator witnesses and budget refusals in compressed agent context.
```

## Without git

All runtime commands and SDK functions work in a plain tracker without Git on PATH. No repository, branch, subprocess, side database or package journal is needed. Only development tasks such as commit auditing and release automation use Git. The same conformance cases run against independent directory clients and injected, access-scoped SDK clients sharing a no-Git tracker. Database and remote adapters need their own conformance runs (pm-cli issues 1399, 1587 and 1588). Missing atomicity guarantees and explicit authorization or snapshot denials return `backend_unsupported` before storage access.

## Supported calculations and limits

Supported units are `ms`, `s`, `min`, `h`, `m`, `cm`, `km`, `g`, `kg`, `B`, `kB`, `MB`, `GB`, `KiB`, `MiB`, `GiB`, `count`, `token`, `ratio` and `%`. Decimal (`kB`, `MB`, `GB`) and binary (`KiB`, `MiB`, `GiB`) data units are distinct and convert exactly. Fractions have at most 80 digits per component and use exact rational factors. Identity conversion returns the normalized input directly. Other conversions reduce the source/destination factor ratio before multiplying; the precision limit applies to the reduced final result, so a temporary base-unit value cannot reject an otherwise fitting conversion. No floating point value decides ordering.

The package supports typed binary expressions for subtraction, dimensionless scaling, same-dimension division and explicitly reviewed disjoint-partition addition. It refuses unwitnessed addition, compound dimensions and general population joins. General unit expressions and weighted ratio aggregation remain separate features (`pm-unit-unit-ast`, `pm-unit-weighted-ratios`). Comparison and subtraction across different semantic kinds require an explicit pinned mapping. Division permits distinct semantic kinds without a mapping. Both operands still need the same subject, population and window. Multiplication by a dimensionless scale also permits different semantic kinds. A mapping is valid only for comparison and subtraction. Windows must match unless the caller explicitly opts into cross-window comparison and retains its window witness. Interval arithmetic selects the exact extrema before checking the precision limit. Overlapping uncertainty intervals abstain from ordering. Unknown operands propagate explicit missing identities.

Each owner is limited to 128 observations, 128 derivations, 32 declarations, 256 replay receipts and 64 KiB canonical state. Capacity refuses with a partition/successor remedy; it never evicts replay identity. Explicit declarations and derivations never auto-rebase; only immutable observation appends may retry native CAS, at most three attempts.

The SDK privacy scanner rejects credential-shaped values; home paths, email shapes, malformed Unicode, ANSI/control sequences, prototype keys, cyclic objects and oversized strings are refused before writes. Email detection is a heuristic. Instruction-like prose is inert data in structured output, never executable code. Native immutable history can retain previous submissions: use host history-redaction and provider retention policy for sensitive material. Attribution is not authenticated identity or access control. There is no telemetry, model call or network egress in the package runtime.

## Evidence and exit codes

Packet `omitted` counts only rows remaining after the current page; the final
page reports zero and has no continuation. Choose one transport for each output
control: package and native budget, cursor or limit flags cannot be combined,
even when both values agree.

See [real-data receipts](docs/real-data.md) and [architecture](ARCHITECTURE.md). The corpus uses pinned public source trackers and digest-pinned [policy examples owned by this repository](docs/policy-examples.md). Run `npm run release:check` and `bun run release:check` for exact source coverage, lint, duplication, documentation, security audit, native tests, packed consumers, allowlisted packaging and behavioral revert proofs. Publishing is disabled until `PM_RELEASE_APPROVED` is exactly `true` on main; the workflow publishes only the verified archived tarball with OIDC provenance.

| Exit | Meaning |
| --- | --- |
| 0 | Successful read/write; diagnostic non-comparability is data |
| 2 | Invalid input/record/version, unsupported unit, precision/capacity or budget refusal |
| 3 | Owner or quantity not found |
| 4 | Revision/operation/cursor conflict, contention or refused arithmetic, including arithmetic across different windows |
| 5 | Unsupported backend, permission/completeness failure or unknown write outcome |

Native contracted host errors retain their native process exit code. A successful calculation reproduces submitted numbers; it does not verify real-world truth or freshness.
