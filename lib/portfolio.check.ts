/** Run: node --experimental-strip-types lib/portfolio.check.ts */
import assert from "node:assert/strict";
import { average, trafficLight, type LightRule } from "./portfolio.ts";

const rule = (direction: LightRule["direction"], y?: number | null, r?: number | null): LightRule => ({ direction, yellow_pct: y, red_pct: r });

assert.equal(average([100, null, 200]), 150, "missing values are skipped, not counted as 0");
assert.equal(average([null]), null);

const cost = rule("lower_better", 20, 40); // avg 100 → <120 green, 120–139.99 yellow, ≥140 red
assert.deepEqual([80, 119, 120, 139, 140, 300].map((v) => trafficLight(v, cost, 100)), ["green", "green", "yellow", "yellow", "red", "red"]);
const roas = rule("higher_better", 20, 40); // avg 5 → >4 green, 3–4 yellow, ≤3 red
assert.deepEqual([9, 4.5, 4, 3.1, 3, 0].map((v) => trafficLight(v, roas, 5)), ["green", "green", "yellow", "yellow", "red", "red"]);
assert.deepEqual([119, 120, 140].map((v) => trafficLight(v, rule("lower_better", null, null), 100)), ["green", "yellow", "red"], "unset % → 20 / 40");
assert.equal(trafficLight(130, rule("lower_better", 10, 25), 100), "red", "admin's own %");
assert.equal(trafficLight(5, cost, null), "gray", "no average");
assert.equal(trafficLight(5, cost, 0), "gray", "zero average can't anchor a %");
assert.equal(trafficLight(null, cost, 100), "gray");

console.log("OK — portfolio traffic lights");
