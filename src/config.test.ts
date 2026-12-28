import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { buildArgv, parseConfig, resolveRoute, settings, substitute, type RouterConfig } from "./config.ts";

const CFG: RouterConfig = {
  roles: {
    planner: { vendor: "claude", model: "sonnet-5", effort: "medium" },
    builder: { vendor: "codex", model: "gpt-6.1-terra", effort: "medium" },
  },
  bands: [
    { name: "value", models: { claude: "sonnet-5", codex: "gpt-6.1-terra" } },
    { name: "frontier", models: { claude: "opus-4.8", codex: "gpt-6.2-sol" } },
  ],
  dispatch: {
    claude: "claude -p --model {model} --effort {effort} {prompt}",
    codex: "codex exec --skip-git-repo-check --sandbox workspace-write -m {model} -c model_reasoning_effort={effort} {prompt}",
  },
};

test("resolveRoute returns the role's static tier", () => {
  const r = resolveRoute(CFG, "builder");
  assert.deepEqual(r, { role: "builder", vendor: "codex", model: "gpt-6.1-terra", effort: "medium" });
});

test("resolveRoute throws a clear error naming known roles on an unknown role", () => {
  assert.throws(() => resolveRoute(CFG, "designer"), /unknown role: designer.*planner.*builder/i);
});

test("substitute swaps to the equal-caliber model on the other vendor, preserving effort and role", () => {
  const r = resolveRoute(CFG, "planner"); // claude / sonnet-5
  const s = substitute(CFG, r, "codex");
  assert.deepEqual(s, { role: "planner", vendor: "codex", model: "gpt-6.1-terra", effort: "medium" });
});

test("substitute is a no-op when already on the target vendor", () => {
  const r = resolveRoute(CFG, "planner"); // already claude
  assert.deepEqual(substitute(CFG, r, "claude"), r);
});

test("substitute throws when the model belongs to no band (failover would dead-end)", () => {
  const orphan = { role: "x", vendor: "claude" as const, model: "ghost-9", effort: "low" };
  assert.throws(() => substitute(CFG, orphan, "codex"), /ghost-9.*no band/i);
});

test("substitute throws when the matching band has no model for the target vendor", () => {
  const unpaired: RouterConfig = {
    ...CFG,
    bands: [{ name: "frontier-claude-only", models: { claude: "opus-4.8" } }],
  };
  const route = { role: "reviewer", vendor: "claude" as const, model: "opus-4.8", effort: "high" };

  assert.throws(
    () => substitute(unpaired, route, "codex"),
    /band frontier-claude-only has no codex model.*unpaired band/i,
  );
});

test("buildArgv splits the template into argv, drops {prompt}, and fills model/effort", () => {
  assert.deepEqual(
    buildArgv(CFG, resolveRoute(CFG, "builder")),
    ["codex", "exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "-m", "gpt-6.1-terra", "-c", "model_reasoning_effort=medium"],
  );
});

test("buildArgv write:false swaps the codex sandbox to read-only and adds plan mode for claude", () => {
  const codex = buildArgv(CFG, { ...resolveRoute(CFG, "builder"), write: false });
  assert.equal(codex[codex.indexOf("--sandbox") + 1], "read-only");
  assert.equal(codex.filter((part) => part === "--sandbox").length, 1);
  const claude = buildArgv(CFG, { ...resolveRoute(CFG, "planner"), write: false });
  assert.deepEqual(claude.slice(-2), ["--permission-mode", "plan"]);
});

test("buildArgv write:false appends a read-only sandbox when the codex template has none", () => {
  const cfg: RouterConfig = { ...CFG, dispatch: { ...CFG.dispatch, codex: "codex exec -m {model} -c model_reasoning_effort={effort}" } };
  assert.deepEqual(buildArgv(cfg, { ...resolveRoute(cfg, "builder"), write: false }).slice(-2), ["--sandbox", "read-only"]);
});

test("resolveRoute carries write:false from the tier", () => {
  const cfg: RouterConfig = { ...CFG, roles: { ...CFG.roles, reviewer: { vendor: "claude", model: "opus-4.8", effort: "high", write: false, prefer: "other" } } };
  assert.equal(resolveRoute(cfg, "reviewer").write, false);
  assert.equal("write" in resolveRoute(cfg, "builder"), false);
});

test("settings fills defaults for intercept, holdPercent and maxCodexJobs", () => {
  assert.deepEqual(settings(CFG), { intercept: { grunt: "grunt", reviewer: "reviewer" }, holdPercent: 95, maxCodexJobs: 3 });
  assert.equal(settings({ ...CFG, maxCodexJobs: 1 }).maxCodexJobs, 1);
});

test("parseConfig rejects a config whose role model is absent from every band", () => {
  const bad = JSON.stringify({
    roles: { builder: { vendor: "claude", model: "not-in-any-band", effort: "high" } },
    bands: [{ name: "value", models: { claude: "sonnet-5", codex: "gpt-6.1-terra" } }],
    dispatch: CFG.dispatch,
  });
  assert.throws(() => parseConfig(bad), /not-in-any-band.*band/i);
});

test("parseConfig rejects a role model that appears only under the other vendor", () => {
  const bad = JSON.stringify({
    roles: { builder: { vendor: "claude", model: "gpt-6.1-terra", effort: "medium" } },
    bands: [{ name: "value", models: { claude: "sonnet-5", codex: "gpt-6.1-terra" } }],
    dispatch: CFG.dispatch,
  });
  assert.throws(() => parseConfig(bad), /builder.*gpt-6\.1-terra.*vendor claude/i);
});

test("parseConfig rejects a role with a missing required tier field", () => {
  const bad = JSON.stringify({
    roles: { builder: { vendor: "codex", model: "gpt-6.1-terra" } },
    bands: [{ name: "value", models: { claude: "sonnet-5", codex: "gpt-6.1-terra" } }],
    dispatch: CFG.dispatch,
  });
  assert.throws(() => parseConfig(bad), /role builder.*effort/i);
});

test("parseConfig accepts a one-sided band and a role on its present vendor", () => {
  const raw = JSON.stringify({
    roles: { reviewer: { vendor: "claude", model: "opus-4.8", effort: "high" } },
    bands: [{ name: "frontier-claude-only", models: { claude: "opus-4.8" } }],
    dispatch: CFG.dispatch,
  });

  const cfg = parseConfig(raw);

  assert.deepEqual(cfg.bands[0], {
    name: "frontier-claude-only",
    models: { claude: "opus-4.8" },
  });
  assert.deepEqual(resolveRoute(cfg, "reviewer"), {
    role: "reviewer",
    vendor: "claude",
    model: "opus-4.8",
    effort: "high",
  });
});

test("parseConfig rejects a band with no vendor models", () => {
  const bad = JSON.stringify({
    roles: {},
    bands: [{ name: "empty", models: {} }],
    dispatch: CFG.dispatch,
  });

  assert.throws(
    () => parseConfig(bad),
    /band empty must name a model for at least one vendor/i,
  );
});

test("parseConfig rejects an empty model for a present vendor", () => {
  const bad = JSON.stringify({
    roles: {},
    bands: [{ name: "broken", models: { claude: "", codex: "gpt-6.2-sol" } }],
    dispatch: CFG.dispatch,
  });

  assert.throws(
    () => parseConfig(bad),
    /band broken model for claude must be a non-empty string/i,
  );
});

test("parseConfig rejects a missing dispatch key", () => {
  const bad = JSON.stringify({
    roles: { builder: { vendor: "codex", model: "gpt-6.1-terra", effort: "medium" } },
    bands: [{ name: "value", models: { claude: "sonnet-5", codex: "gpt-6.1-terra" } }],
  });
  assert.throws(() => parseConfig(bad), /dispatch/i);
});

test("parseConfig accepts templates without {prompt} (prompt goes on stdin)", () => {
  const raw = JSON.stringify({
    roles: CFG.roles,
    bands: CFG.bands,
    dispatch: { claude: "claude -p --model {model} --effort {effort}", codex: "codex exec -m {model} -c model_reasoning_effort={effort}" },
  });
  assert.doesNotThrow(() => parseConfig(raw));
});

test("parseConfig rejects quotes or shell syntax in a dispatch template", () => {
  for (const codex of ["codex exec -m {model} -c 'x={effort}'", "codex exec -m {model} {effort} | tee out", "codex exec -m $M {model} {effort}"]) {
    const bad = JSON.stringify({ roles: CFG.roles, bands: CFG.bands, dispatch: { ...CFG.dispatch, codex } });
    assert.throws(() => parseConfig(bad), /codex must be plain words/i, codex);
  }
});

test("parseConfig validates write, prefer, intercept and numeric settings", () => {
  const base = { roles: CFG.roles, bands: CFG.bands, dispatch: CFG.dispatch };
  const cases: Array<[unknown, RegExp]> = [
    [{ ...base, roles: { ...CFG.roles, x: { vendor: "codex", model: "gpt-6.1-terra", effort: "low", write: "no" } } }, /write must be a boolean/],
    [{ ...base, roles: { ...CFG.roles, x: { vendor: "codex", model: "gpt-6.1-terra", effort: "low", prefer: "codex" } } }, /prefer must be "other"/],
    [{ ...base, intercept: { grunt: "ghost" } }, /intercept grunt names unknown role ghost/],
    [{ ...base, maxCodexJobs: -1 }, /maxCodexJobs must be a non-negative number/],
    [{ ...base, calibrated: "soon" }, /calibrated must be an ISO date/],
  ];
  for (const [cfg, pattern] of cases) assert.throws(() => parseConfig(JSON.stringify(cfg)), pattern);
});

test("the shipped default config parses and validates", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const raw = readFileSync(join(here, "..", "config", "default.json"), "utf8");
  const cfg = parseConfig(raw);
  // every role resolves and every role model can substitute across vendors
  for (const role of Object.keys(cfg.roles)) {
    const r = resolveRoute(cfg, role);
    const other = r.vendor === "claude" ? "codex" : "claude";
    assert.doesNotThrow(() => substitute(cfg, r, other), `role ${role} must be substitutable`);
  }
  // Sonnet and Sol are each in two bands; the first match must pair them
  const to = (vendor: "claude" | "codex", model: string) =>
    substitute(cfg, { role: "x", vendor, model, effort: "medium" }, vendor === "claude" ? "codex" : "claude").model;
  assert.equal(to("claude", "claude-sonnet-5-6"), "gpt-6.2-sol");
  assert.equal(to("codex", "gpt-6.2-sol"), "claude-sonnet-5-6");
  assert.equal(to("codex", "gpt-6.1-terra"), "claude-sonnet-5-6");
  assert.equal(to("claude", "claude-opus-5-6"), "gpt-6.2-sol");
});
