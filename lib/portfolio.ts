/**
 * lib/portfolio.ts
 * Traffic lights for /facebook/portfolio KPI cards: how much worse than the average
 * of every account, whichever are shown. ADSCAN uses the same rule (withAverages). worse ≥ red_pct → red, worse ≥ yellow_pct → yellow, else green.
 * (target / green_min / yellow_min / threshold_mode columns are no longer used.)
 */
export type Light = "green" | "yellow" | "red" | "gray";
export type LightRule = {
  direction: "higher_better" | "lower_better";
  yellow_pct?: number | null; // unset → DEFAULT_YELLOW_PCT
  red_pct?: number | null; // unset → DEFAULT_RED_PCT
};
export const DEFAULT_YELLOW_PCT = 20;
export const DEFAULT_RED_PCT = 40;

export const pcts = (r: LightRule) => ({ yellow: r.yellow_pct ?? DEFAULT_YELLOW_PCT, red: r.red_pct ?? DEFAULT_RED_PCT });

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
  const worse = worseThanAvgPct(value, avg, rule.direction);
  if (worse == null) return "gray";
  const { yellow, red } = pcts(rule);
  if (worse >= red) return "red";
  if (worse >= yellow) return "yellow";
  return "green";
}
