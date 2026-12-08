import { insist } from './errors.ts';

/** Effective policy for a workspace that hasn't specified an output budget. */
export const DEFAULT_UNIT_SETTINGS: Readonly<{ output_budget: number }> = Object.freeze({ output_budget: 1600 });

/** Validate an output control without rounding or accepting trailing garbage. */
export function integer(value: unknown, fallback: number, label = 'Output control'): number {
  if (value === undefined) return fallback;
  insist((typeof value === 'string' || typeof value === 'number') && /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0, 'invalid_input', `${label} must be a positive integer`);
  return Number(value);
}

/** Resolve stored policy, unless an explicit command budget takes precedence over its value. */
export function validateUnitSettings(value: unknown, useStoredBudget = true): typeof DEFAULT_UNIT_SETTINGS {
  if (value === undefined) return DEFAULT_UNIT_SETTINGS;
  insist(value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => key === 'output_budget'),
    'invalid_record', 'The unit section in settings.json must be an object containing only the optional output_budget key', 'Fix or remove the unit section in settings.json');
  if (!useStoredBudget) return DEFAULT_UNIT_SETTINGS;
  const budget = integer((value as { output_budget?: unknown }).output_budget, DEFAULT_UNIT_SETTINGS.output_budget, 'unit.output_budget in settings.json');
  insist(budget <= 8192, 'invalid_input', 'unit.output_budget in settings.json exceeds the 8192 token ceiling', 'Set unit.output_budget in settings.json to an integer from 1 to 8192');
  return { output_budget: budget };
}
