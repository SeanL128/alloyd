import { test } from "node:test";
import assert from "node:assert/strict";
import type { RouterConfig } from "./config.ts";
import { stalenessWarnings } from "./staleness.ts";

const CONFIG: RouterConfig = {
  roles: {},
  bands: [
    { name: "frontier", models: { claude: "o", codex: "gpt-a" } },
    { name: "value", models: { claude: "s", codex: "gpt-b" } },
    { name: "cheap", models: { codex: "gpt-c" } },
    { name: "claude-only", models: { claude: "h" } },
  ],
  dispatch: { claude: "claude {model} {effort}", codex: "codex {model} {effort}" },
};

test("stalenessWarnings flags missing and legacy codex models", () => {
  const warnings = stalenessWarnings(CONFIG, [{ slug: "gpt-a" }, { slug: "gpt-b", upgrade: { model: "gpt-z" } }]);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0]!, /band value: codex model gpt-b is legacy/);
  assert.match(warnings[1]!, /band cheap: codex model gpt-c is not in/);
  assert.match(stalenessWarnings(CONFIG, [{ slug: "gpt-a" }, { slug: "gpt-b", visibility: "hide" }, { slug: "gpt-c" }])[0]!, /gpt-b is legacy/);
});

test("stalenessWarnings skips the model check when the list is unavailable and flags old calibration", () => {
  const now = Date.parse("2027-06-01");
  assert.deepEqual(stalenessWarnings(CONFIG, undefined, now), []);
  assert.deepEqual(stalenessWarnings({ ...CONFIG, calibrated: "2027-04-01" }, undefined, now), []);
  assert.match(stalenessWarnings({ ...CONFIG, calibrated: "2026-12-08" }, undefined, now)[0]!, /calibrated 175 days ago/);
});
