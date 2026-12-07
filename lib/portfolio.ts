/**
 * lib/portfolio.ts
 * Traffic-light rules for /facebook/portfolio KPI cards.
 *   fixed   — green_min / yellow_min with their operators (the original rule)
 *   average — how much worse than the average of the accounts shown:
 *             worse ≥ red_pct → red, worse ≥ yellow_pct → yellow, else green
 */
export type Light = "green" | "yellow" | "red" | "gray";
export type Op = "<" | "<=" | ">" | ">=";
export type LightRule = {
  direction: "higher_better" | "lower_better";
  green_min: number | null;
  yellow_min: number | null;
  green_op: Op | null;
  yellow_op: Op | null;
  threshold_mode?: "fixed" | "average" | null; // missing before migration 048 → fixed
  yellow_pct?: number | null;
  red_pct?: number | null;
};

function compare(value: number, op: string, threshold: number): boolean {
  if (op === "<") return value < threshold;
  if (op === "<=") return value <= threshold;
  if (op === ">") return value > threshold;
  if (op === ">=") return value >= threshold;
  return false;
}

/** Mean of the values that exist; null when none do. */
export function average(values: (number | null)[]): number | null {
  const v = values.filter((x): x is number => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

/** % worse than the average (negative = better); null when the average can't anchor a %. */
export function worseThanAvgPct(value: number, avg: number | null, direction: LightRule["direction"]): number | null {
  if (avg == null || avg <= 0) return null;
  return ((direction === "lower_better" ? value - avg : avg - value) / avg) * 100;
}

export function trafficLight(value: number | null, rule: LightRule, avg: number | null): Light {
  if (value == null) return "gray";
  if (rule.threshold_mode === "average") {
    const { yellow_pct: y, red_pct: r } = rule;
    if (y == null && r == null) return "gray";
    const worse = worseThanAvgPct(value, avg, rule.direction);
    if (worse == null) return "gray";
    if (r != null && worse >= r) return "red";
    if (y != null && worse >= y) return "yellow";
    return "green";
  }
  const { green_min, yellow_min, green_op, yellow_op } = rule;
  if (green_min === null && yellow_min === null) return "gray";
  if (green_min !== null && compare(value, green_op ?? ">=", green_min)) return "green";
  if (yellow_min !== null && compare(value, yellow_op ?? ">=", yellow_min)) return "yellow";
  return "red";
}
