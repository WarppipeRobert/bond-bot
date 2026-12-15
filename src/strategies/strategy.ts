/** A TradingView strategy an admin registered; alerts name it in `strategy`. */
export interface Strategy {
  readonly id: number;
  readonly name: string;
}

export const STRATEGY_NAME_MAX_LENGTH = 64;

/** Trims and collapses whitespace; undefined when empty or not a string. */
export function normalizeStrategyName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().replace(/\s+/g, ' ');
  return name.length === 0 ? undefined : name;
}

/** Parses `1,2,3` / `1 2` / `1, 2`; undefined when anything is not a positive id. */
export function parseStrategyIds(value: string): readonly number[] | undefined {
  const parts = value.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0 || !parts.every((part) => /^[1-9]\d{0,8}$/.test(part))) return undefined;
  return [...new Set(parts.map(Number))];
}
