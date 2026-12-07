/** Run: node --experimental-strip-types lib/portfolio.check.ts */
import assert from "node:assert/strict";
import { average, trafficLight, type LightRule } from "./portfolio.ts";

const avgRule = (direction: LightRule["direction"], y: number | null, r: number | null): LightRule =>
  ({ direction, green_min: null, yellow_min: null, green_op: null, yellow_op: null, threshold_mode: "average", yellow_pct: y, red_pct: r });

assert.equal(average([100, null, 200]), 150, "missing values are skipped, not counted as 0");
assert.equal(average([null]), null);

const cost = avgRule("lower_better", 20, 40); // avg 100 → ≤119.99 green, 120–139.99 yellow, ≥140 red
assert.deepEqual([80, 119, 120, 139, 140, 300].map((v) => trafficLight(v, cost, 100)), ["green", "green", "yellow", "yellow", "red", "red"]);
const roas = avgRule("higher_better", 20, 40); // avg 5 → ≥4.01 green, 3–4 yellow, ≤3 red
assert.deepEqual([9, 4.5, 4, 3.1, 3, 0].map((v) => trafficLight(v, roas, 5)), ["green", "green", "yellow", "yellow", "red", "red"]);
assert.equal(trafficLight(150, avgRule("lower_better", 20, null), 100), "yellow", "red unset → never red");
assert.equal(trafficLight(150, avgRule("lower_better", null, null), 100), "gray", "no % set");
assert.equal(trafficLight(5, cost, null), "gray", "no average");
assert.equal(trafficLight(5, cost, 0), "gray", "zero average can't anchor a %");
assert.equal(trafficLight(null, cost, 100), "gray");

const fixed: LightRule = { direction: "higher_better", green_min: 3, yellow_min: 2, green_op: ">=", yellow_op: ">=" };
assert.deepEqual([3, 2.5, 1].map((v) => trafficLight(v, fixed, 999)), ["green", "yellow", "red"], "fixed mode ignores the average (and rows from before migration 048)");

console.log("OK — portfolio traffic lights");
