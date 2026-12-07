import { insist, UnitRefusal } from './errors.ts';
import { parse, RationalSchema, UnitCodeSchema, QuantityInputSchema, QuantitySetSchema, ExpressionSchema, digest, canonical } from './schema.ts';
import type { Rational, Quantity, QuantitySet, UnitCode, Expression, DomainDeclaration, SemanticCompatibility } from './schema.ts';
/** Exact rational reduction, including safe negative zero and precision limits. */
export function rational(value: Rational): Rational {
  const input = parse(RationalSchema, value);
  return reduced(BigInt(input.numerator), BigInt(input.denominator));
}
/** Reduce a fraction without applying the transport precision limit. */
function reduced(n: bigint, d: bigint): Rational {
  insist(d !== 0n, 'divide_by_zero', 'The exact denominator is zero', 'Record a nonzero denominator witness');
  let a = n < 0n ? -n : n; let b = d;
  while (b !== 0n) { const next = a % b; a = b; b = next; }
  return { numerator: (n / a).toString(), denominator: (d / a).toString() };
}
/** The precision limit applies to canonical fractions. */
function fits(result: Rational): boolean {
  return result.numerator.replace('-', '').length <= 80 && result.denominator.length <= 80;
}
/** Serialize an exact result after reducing it. */
function checked(n: bigint, d: bigint): Rational {
  const result = reduced(n, d);
  insist(fits(result), 'limit_exceeded', 'Exact rational precision exceeds eighty digits', 'Partition the calculation or submit smaller exact operands');
  return result;
}
/** Internal numerator and positive denominator, free of transport precision limits. */
type Fraction = readonly [bigint, bigint];

/** Validate public operands before entering unchecked intermediate arithmetic. */
function fraction(value: Rational): Fraction {
  const { numerator, denominator } = rational(value);
  return [BigInt(numerator), BigInt(denominator)];
}

/** Combine exact intermediates and keep the sign in the numerator. */
function combine([a, b]: Fraction, [c, d]: Fraction, op: Expression['op']): Fraction {
  if (op === 'add') return [a * d + c * b, b * d];
  if (op === 'subtract') return [a * d - c * b, b * d];
  if (op === 'multiply') return [a * c, b * d];
  return c < 0n ? [-a * d, -b * c] : [a * d, b * c];
}
/** Exact four-operation arithmetic with checked final precision. */
export function arithmetic(left: Rational, right: Rational, op: Expression['op']): Rational {
  insist(['add', 'subtract', 'multiply', 'divide'].includes(op), 'invalid_input', 'Unsupported arithmetic operation');
  return checked(...combine(fraction(left), fraction(right), op));
}
/** Compare exact fractions without serializing a converted intermediate. */
function orderFractions([a, b]: Fraction, [c, d]: Fraction): -1 | 0 | 1 {
  const delta = a * d - c * b;
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
}
/** Exact ordering never uses rounded display values. */
export function order(left: Rational, right: Rational): -1 | 0 | 1 {
  return orderFractions(fraction(left), fraction(right));
}
/** Finite exact dictionary: dimension and rational scale to the base unit. */
export const units: Record<UnitCode, { dimension: string; factor: Rational }> = {
  ms: { dimension: 'time', factor: { numerator: '1', denominator: '1000' } }, s: { dimension: 'time', factor: { numerator: '1', denominator: '1' } }, min: { dimension: 'time', factor: { numerator: '60', denominator: '1' } }, h: { dimension: 'time', factor: { numerator: '3600', denominator: '1' } },
  m: { dimension: 'length', factor: { numerator: '1', denominator: '1' } }, cm: { dimension: 'length', factor: { numerator: '1', denominator: '100' } }, km: { dimension: 'length', factor: { numerator: '1000', denominator: '1' } },
  g: { dimension: 'mass', factor: { numerator: '1', denominator: '1' } }, kg: { dimension: 'mass', factor: { numerator: '1000', denominator: '1' } },
  B: { dimension: 'data', factor: { numerator: '1', denominator: '1' } }, KiB: { dimension: 'data', factor: { numerator: '1024', denominator: '1' } }, MiB: { dimension: 'data', factor: { numerator: '1048576', denominator: '1' } }, GiB: { dimension: 'data', factor: { numerator: '1073741824', denominator: '1' } },
  kB: { dimension: 'data', factor: { numerator: '1000', denominator: '1' } }, MB: { dimension: 'data', factor: { numerator: '1000000', denominator: '1' } }, GB: { dimension: 'data', factor: { numerator: '1000000000', denominator: '1' } },
  count: { dimension: 'count', factor: { numerator: '1', denominator: '1' } }, token: { dimension: 'token', factor: { numerator: '1', denominator: '1' } },
  ratio: { dimension: 'ratio', factor: { numerator: '1', denominator: '1' } }, '%': { dimension: 'ratio', factor: { numerator: '1', denominator: '100' } },
};
/** Scale an intermediate across already checked compatible units without bounding the transport. */
function scaled(value: Rational, from: UnitCode, to: UnitCode): Fraction {
  const [n, d] = fraction(value);
  const source = units[from].factor;
  const target = units[to].factor;
  return [n * BigInt(source.numerator) * BigInt(target.denominator), d * BigInt(source.denominator) * BigInt(target.numerator)];
}
/** Order operands already checked for equivalent dimensions. */
export function orderInUnits(left: Rational, right: Rational, leftUnit: UnitCode, rightUnit: UnitCode): -1 | 0 | 1 {
  return orderFractions(fraction(left), scaled(right, rightUnit, leftUnit));
}
/** Convert using a reduced scale ratio, bounding the final result rather than a base-unit intermediate. */
export function convert(value: Rational, from: UnitCode, to: UnitCode): Rational {
  parse(UnitCodeSchema, from); parse(UnitCodeSchema, to);
  insist(units[from].dimension === units[to].dimension, 'dimension_mismatch', 'Unit dimensions differ', 'Choose a unit with the same dimension');
  if (from === to) return rational(value);
  const factor = arithmetic(units[from].factor, units[to].factor, 'divide');
  return arithmetic(value, factor, 'multiply');
}
/** Normalize both submitted and persisted observations through the same function. */
export function normalizeQuantity(raw: unknown): Quantity {
  const q = parse(QuantityInputSchema, raw);
  if (q.value !== null) q.value = rational(q.value);
  if (q.uncertainty) {
    q.uncertainty = { lower: rational(q.uncertainty.lower), upper: rational(q.uncertainty.upper) };
    insist(q.value !== null && order(q.uncertainty.lower, q.value) <= 0 && order(q.value, q.uncertainty.upper) <= 0, 'invalid_input', 'Interval must contain the declared value');
  }
  return q;
}
/** Selected immutable observation or derived quantity; absence never becomes zero. */
export function quantity(state: QuantitySet, id: string): Quantity {
  const found = [...state.observations, ...state.derivations.map(row => row.quantity)].find(row => row.quantity_id === id);
  insist(found, 'not_found', 'Quantity identity was not found', 'Select an existing quantity from unit packet'); return found;
}
/** Compare dimensions, meaning and declared population independently. */
export function incompatibility(left: Quantity, right: Quantity): string | null {
  if (units[left.unit_code].dimension !== units[right.unit_code].dimension) return 'dimension_mismatch';
  if (left.semantic_kind !== right.semantic_kind) return 'semantic_mismatch';
  if (left.subject_ref !== right.subject_ref || left.population_key !== right.population_key || left.population_digest !== right.population_digest) return 'population_mismatch';
  if (left.time_window !== right.time_window) return 'window_mismatch';
  return null;
}
/** Resolve an immutable reviewed assertion; declaration and quantity namespaces are separate. */
export function domainDeclaration(state: QuantitySet, id: string): DomainDeclaration {
  const found = state.declarations?.find(row => row.declaration_id === id);
  insist(found, 'not_found', 'Domain declaration was not found', 'Select a reviewed declaration from the owner state'); return found;
}
/** Verify exact operand pins and the contextual boundaries that a review cannot override. */
export function validateDeclaration(state: QuantitySet, declaration: DomainDeclaration): void {
  const [left, right] = declaration.operands.map(pin => {
    const value = quantity(state, pin.quantity_id);
    insist(digest(value) === pin.digest, 'invalid_input', 'Reviewed operand digest differs', 'Review the exact immutable operands again'); return value;
  });
  if (declaration.kind === 'semantic_compatibility') {
    insist(left.semantic_kind !== right.semantic_kind, 'invalid_input', 'A mapping must name two distinct semantic kinds');
    const mismatch = incompatibility(left, { ...right, semantic_kind: left.semantic_kind });
    insist(mismatch === null, mismatch ?? 'invalid_input', 'Reviewed quantities must share dimension, subject, population and window');
    insist(left.population_key === declaration.population_key && left.population_digest === declaration.population_digest, 'population_mismatch', 'The declared population differs from the operands');
    return;
  }
  insist(left.quantity_id !== right.quantity_id && left.population_key !== right.population_key && left.population_digest !== right.population_digest, 'unsafe_overlap', 'Partition members must name distinct populations', 'Do not add a population to itself or to its subset');
  insist(units[left.unit_code].dimension === units[right.unit_code].dimension, 'dimension_mismatch', 'Partition dimensions differ');
  insist(left.semantic_kind === right.semantic_kind, 'semantic_mismatch', 'Partition meanings differ');
  insist(left.subject_ref === right.subject_ref, 'population_mismatch', 'Partition subjects differ');
  insist(left.time_window === right.time_window, 'window_mismatch', 'Partition windows differ');
  insist([left, right].every(value => value.population_key !== declaration.population_key && value.population_digest !== declaration.population_digest), 'unsafe_overlap', 'Union must have a distinct population identity', 'Name the union explicitly instead of reusing a member population');
}
/** Comparison can select only a semantic compatibility mapping. */
export function reviewedOperands(state: QuantitySet, id: string, left: string, right: string, operation: 'compare'): SemanticCompatibility;
/** Expressions select a declaration appropriate for their binary operator. */
export function reviewedOperands(state: QuantitySet, id: string, left: string, right: string, operation: Expression['op']): DomainDeclaration;
/** Check the requested operation and orientation against the immutable reviewed pair. */
export function reviewedOperands(state: QuantitySet, id: string, left: string, right: string, operation: Expression['op'] | 'compare') {
  const declaration = domainDeclaration(state, id);
  const partition = declaration.kind === 'disjoint_partition';
  insist(partition ? operation === 'add' : operation === 'subtract' || operation === 'compare', 'invalid_input', 'The review does not cover this operation');
  const [first, second] = declaration.operands;
  const forward = first.quantity_id === left && second.quantity_id === right;
  const reverse = !partition && declaration.direction === 'symmetric' && first.quantity_id === right && second.quantity_id === left;
  insist(forward || reverse, 'invalid_input', 'The review does not cover this ordered operand pair');
  validateDeclaration(state, declaration);
  return declaration;
}
/** Resolve an optional declaration for the evaluator and its persisted witness. */
export function expressionDeclaration(state: QuantitySet, ast: Expression): DomainDeclaration | undefined {
  if (ast.declaration_id === undefined) return undefined;
  insist(ast.op !== 'multiply' && ast.op !== 'divide', 'invalid_input', 'The review does not cover this operation');
  return reviewedOperands(state, ast.declaration_id, ast.left, ast.right, ast.op);
}
/** Evaluate a bounded typed expression, retaining denominator witnesses and unknowns. */
export function evaluateQuantityExpression(raw: QuantitySet, expression: Expression): Quantity {
  const state = readState(raw); const ast = parse(ExpressionSchema, expression); return evaluate(state, ast);
}
/** Track whether every intermediate would fit the precision policy of earlier readers. */
function trackLegacy(legacy: { fits: boolean } | undefined, values: Fraction[]): void {
  if (legacy?.fits) legacy.fits = values.every(value => fits(reduced(...value)));
}
/** Remedy available to comparison and subtraction for different semantic labels. */
export function semanticMappingRemedy(selector = 'declaration_id'): string {
  return `Use matching semantic kinds or select a reviewed semantic mapping with ${selector} after matching dimension, subject, population and window`;
}
/** Shared deterministic evaluator for admitted state; no shell or expression evaluation. */
export function evaluate(state: QuantitySet, ast: Expression, legacy?: { fits: boolean }, replay = false): Quantity {
  const left = quantity(state, ast.left); const right = quantity(state, ast.right); const additive = ast.op === 'add' || ast.op === 'subtract';
  const declaration = expressionDeclaration(state, ast);
  if (additive) {
    if (!declaration) {
      const mismatch = incompatibility(left, right);
      const partitionRemedy = 'Record disjoint member populations with matching dimension, meaning, subject and window, then select a reviewed partition';
      const remedy = ast.op === 'add' ? partitionRemedy
        : mismatch === 'semantic_mismatch' ? semanticMappingRemedy() : 'Record matching dimension, subject, population and window for subtraction';
      insist(mismatch === null, mismatch ?? 'invalid_input', 'Operands have incompatible context', remedy);
      insist(ast.op !== 'add', 'unsafe_overlap', 'A disjoint additive partition is not witnessed', partitionRemedy);
    }
  } else {
    insist(left.subject_ref === right.subject_ref && left.population_key === right.population_key && left.population_digest === right.population_digest, 'population_mismatch', 'Multiplicative populations differ', 'Record operands on the same explicit population and window');
    insist(left.time_window === right.time_window, 'window_mismatch', 'Multiplicative windows differ', 'Record operands on the same explicit window; cross-window arithmetic is unsupported');
  }
  let unit = left.unit_code; let rightUnit = right.unit_code;
  if (!additive) {
    if (units[right.unit_code].dimension === 'ratio') rightUnit = 'ratio';
    else { insist(ast.op === 'divide' && units[left.unit_code].dimension === units[right.unit_code].dimension, 'unsupported_unit', 'Compound dimensions are deferred in the first release', 'Use a dimensionless scale or a same-dimension exact ratio'); unit = 'ratio'; rightUnit = left.unit_code; }
  } else rightUnit = left.unit_code;
  const valueRight = right.value === null ? null : scaled(right.value, right.unit_code, rightUnit);
  trackLegacy(legacy, valueRight === null ? [] : [valueRight]);
  if (ast.op === 'divide' && valueRight !== null) {
    insist(valueRight[0] !== 0n, 'divide_by_zero', 'The denominator witness is zero', 'Record a nonzero denominator witness');
    // Unit scales and rational denominators are positive, so zero inclusion is scale-independent.
    // Before wide intermediates were supported, a null result could skip the interval check
    // only when the scaled denominator point fit the legacy precision limit.
    if (right.uncertainty && (left.value !== null || !replay || !fits(reduced(...valueRight)))) {
      insist(!(BigInt(right.uncertainty.lower.numerator) <= 0n && BigInt(right.uncertainty.upper.numerator) >= 0n),
        'divide_by_zero', 'Denominator interval contains zero', 'Record a denominator interval excluding zero');
    }
  }
  const mergedProvenance = [...new Map([...left.provenance, ...right.provenance, ...(declaration?.evidence ?? [])].map(ref => [digest(ref), ref])).values()];
  insist(mergedProvenance.length <= 16, 'limit_exceeded', 'Derived quantity would retain more than sixteen distinct source fragments', 'Use operands with fewer distinct sources or partition the calculation');
  const result = { ...left, quantity_id: 'evaluated', value: left.value === null || valueRight === null ? null : checked(...combine(fraction(left.value), valueRight, ast.op)), unit_code: unit,
    ...(declaration ? { population_key: declaration.population_key, population_digest: declaration.population_digest } : {}),
    semantic_kind: `${ast.op}.${digest([left.semantic_kind, right.semantic_kind])}`,
    provenance: mergedProvenance, notes: '', acquisition: 'estimated' as const,
  };
  delete result.uncertainty; delete result.supersedes; delete result.correction_reason; delete result.unknown_reason;
  if (result.value === null) result.unknown_reason = `Missing operands: ${[left.value === null ? ast.left : '', right.value === null ? ast.right : ''].filter(Boolean).join(', ')}`;
  else if (left.uncertainty || right.uncertainty) {
    const l = left.uncertainty ?? { lower: left.value!, upper: left.value! }; const r = right.uncertainty ?? { lower: right.value!, upper: right.value! };
    const bounds = [r.lower, r.upper].map(value => scaled(value, right.unit_code, rightUnit));
    const corners = [l.lower, l.upper].flatMap(a => bounds.map(b => combine(fraction(a), b, ast.op)));
    trackLegacy(legacy, [...bounds, ...corners]);
    corners.sort(orderFractions);
    result.uncertainty = { lower: checked(...corners[0]), upper: checked(...corners[3]) };
  }
  return normalizeQuantity(result);
}
/** Preview every authorized subtraction using the same evaluator on admission and read-back. */
export function previewMapping(state: QuantitySet, declaration: SemanticCompatibility): void {
  const [left, right] = declaration.operands;
  const expression = { op: 'subtract' as const, left: left.quantity_id, right: right.quantity_id, declaration_id: declaration.declaration_id };
  evaluate(state, expression);
  if (declaration.direction === 'symmetric') evaluate(state, { ...expression, left: expression.right, right: expression.left });
}
/** Fail closed on corruption, unsupported versions and broken immutable replay witnesses. */
export function readState(raw: unknown): QuantitySet {
  insist(typeof raw === 'object' && raw !== null && 'version' in raw, 'invalid_record', 'Missing unit state');
  insist(raw.version === 1 || raw.version === 2 || raw.version === 4, 'unsupported_version', 'Unsupported quantity state version', 'Upgrade the package; do not rewrite future state');
  try {
  const state = parse(QuantitySetSchema, raw, true);
  const declarations = state.declarations ?? [];
  insist(new Set(declarations.map(row => row.declaration_id)).size === declarations.length, 'invalid_record', 'Duplicate declaration identities');
  for (const declaration of declarations) validateDeclaration(state, declaration);
  const all = [...state.observations, ...state.derivations.map(row => row.quantity)];
  insist(new Set(all.map(row => row.quantity_id)).size === all.length && new Set(state.operations.map(row => row.operation_id)).size === state.operations.length, 'invalid_record', 'Duplicate immutable identities');
  for (const row of all) { insist(canonical(normalizeQuantity(row)) === canonical(row), 'invalid_record', 'Stored quantity is not canonical'); if (row.supersedes) insist(row.supersedes !== row.quantity_id && all.some(prior => prior.quantity_id === row.supersedes), 'invalid_record', 'Correction reference is invalid'); }
  for (const row of state.derivations) {
    insist(row.declaration_digest === digest(expressionDeclaration(state, row.expression) ?? { policy: 'exact-context-v1' }) && row.operands.length === 2, 'invalid_record', 'Derivation declaration is not pinned');
    for (const [index, key] of [row.expression.left, row.expression.right].entries()) insist(row.operands[index].quantity_id === key && key !== row.quantity.quantity_id && row.operands[index].digest === digest(quantity(state, key)), 'invalid_record', 'Derivation input digest changed');
  }
  for (const [index, operation] of state.operations.entries()) {
    // Historical declarations have no policy marker. Their first derivation can upgrade the owner.
    insist(operation.precision_policy === undefined || (operation.result.kind === 'declare' && operation.precision_policy === state.precision_policy),
      'invalid_record', 'Reviewed declaration requires the recorded owner precision policy');
    insist(operation.result.sequence === index + 1 && operation.result_digest === digest(operation.result), 'invalid_record', 'Replay result is corrupted');
    const target = operation.result.kind === 'create' ? { quantity_set_key: state.quantity_set_key } : operation.result.kind === 'declare' ? domainDeclaration(state, operation.result.identity) : quantity(state, operation.result.identity);
    insist(operation.result.digest === digest(target), 'invalid_record', 'Immutable quantity content changed outside its recorded operation');
  }
  insist(state.operations[0].result.kind === 'create' && state.operations.filter(row => row.result.kind === 'create').length === 1 && state.operations.length === all.length + declarations.length + 1, 'invalid_record', 'Record and replay inventories differ');
  const declarationOperations = state.operations.filter(row => row.result.kind === 'declare');
  insist(declarationOperations.length === declarations.length && new Set(declarationOperations.map(row => row.result.identity)).size === declarations.length, 'invalid_record', 'Declaration and replay inventories differ');
  const available = new Set(state.observations.map(row => row.quantity_id));
  for (const row of state.derivations) {
    insist(row.operands.every(operand => available.has(operand.quantity_id)), 'invalid_record', 'Derivation dependencies are not acyclic');
    const legacy = state.version === 4 ? undefined : { fits: true };
    const expected = { ...evaluate(state, row.expression, legacy, row.quantity.value === null), quantity_id: row.quantity.quantity_id, notes: row.quantity.notes };
    insist(legacy?.fits !== false, 'invalid_record', 'Derivation requires the newer owner precision policy');
    insist(canonical(expected) === canonical(row.quantity), 'invalid_record', 'Derived result does not reproduce its exact witnesses'); available.add(row.quantity.quantity_id);
  }
  for (const declaration of declarations) if (declaration.kind === 'semantic_compatibility') previewMapping(state, declaration);
  insist(Buffer.byteLength(canonical(state)) <= 65536, 'limit_exceeded', 'Quantity owner exceeds 64 KiB', 'Create a successor or partition the quantity set; do not evict receipts');
  return state;
  } catch (error) {
    if (error instanceof UnitRefusal && ['invalid_record', 'limit_exceeded'].includes(error.code)) throw error;
    throw new UnitRefusal('invalid_record', 'Stored quantity context failed validation', 'Review the native owner history; do not silently repair it');
  }
}
