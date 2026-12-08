import { test } from "node:test";
import assert from "node:assert/strict";
import { merge } from "../hooks/usage-writer.ts";

const at = (s: number) => new Date(s * 1000).toISOString();

test("usage-writer merge: fresh reading writes windows in statusline format", () => {
  const out = merge(null, [{ kind: "five_hour", percentUsed: 40, resetsAt: at(1000) }], 5000_000);
  assert.deepEqual(out, { ts: 5000, rate_limits: { five_hour: { used_percentage: 40, resets_at: 1000 } } });
});

test("usage-writer merge: same window keeps the higher percent, older window loses", () => {
  const cached = { other: 1, rate_limits: { five_hour: { used_percentage: 60, resets_at: 1000 }, seven_day: { used_percentage: 9, resets_at: 9000 } } };
  const out = merge(cached, [
    { kind: "five_hour", percentUsed: 50, resetsAt: at(1000) },
    { kind: "seven_day", percentUsed: 1, resetsAt: at(8000) },
  ], 0);
  assert.equal(out.other, 1);
  assert.deepEqual(out.rate_limits, cached.rate_limits);
});

test("usage-writer merge: newer reset replaces even at a lower percent", () => {
  const cached = { rate_limits: { five_hour: { used_percentage: 90, resets_at: 1000 } } };
  const out = merge(cached, [{ kind: "five_hour", percentUsed: 3, resetsAt: at(2000) }], 0);
  assert.deepEqual(out.rate_limits?.five_hour, { used_percentage: 3, resets_at: 2000 });
});
