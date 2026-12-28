import assert from "node:assert/strict";
import { after, test } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "alloyd-failover-"));
const claudeFile = join(dir, "claude-usage.json");
const codexGlob = join(dir, "sessions", "**", "rollout-*.jsonl");
const rolloutFile = join(dir, "sessions", "2026", "07", "15", "rollout-x.jsonl");
const originalClaudeFile = process.env.ALLOYD_CLAUDE_FILE;
const originalCodexGlob = process.env.ALLOYD_CODEX_GLOB;
const originalConfig = process.env.ALLOYD_CONFIG;
const originalHome = process.env.ALLOYD_HOME;

process.env.ALLOYD_CLAUDE_FILE = claudeFile;
process.env.ALLOYD_CODEX_GLOB = codexGlob;
// The shipped default, never the user's ~/.claude/alloyd/active.json fallback.
process.env.ALLOYD_CONFIG = join(import.meta.dirname, "..", "config", "default.json");
process.env.ALLOYD_HOME = join(dir, "home");

// This file has its own node --test process, so these module-level env overrides
// are set before pipeline.ts is imported and cannot race static imports elsewhere.
const { readUsage, readUsageNow, runDispatch } = await import("./pipeline.ts");

const BRIEF = {
  goal: "Ship failover coverage",
  files: ["src/pipeline.ts"],
  constraints: "Use synthetic usage files only",
  acceptance: "Routes correctly",
};

function writeUsage(claudeUsed: number, codexUsed: number): void {
  const now = Date.now();
  mkdirSync(join(dir, "sessions", "2026", "07", "15"), { recursive: true });
  writeFileSync(claudeFile, JSON.stringify({
    ts: now / 1000,
    rate_limits: {
      five_hour: { used_percentage: claudeUsed, resets_at: new Date(now + 3_600_000).toISOString() },
    },
  }));
  writeFileSync(rolloutFile, `${JSON.stringify({
    timestamp: new Date(now).toISOString(),
    payload: {
      rate_limits: {
        primary: { used_percent: codexUsed, resets_at: new Date(now + 3_600_000).toISOString() },
      },
    },
  })}\n`);
}

after(() => {
  rmSync(dir, { recursive: true, force: true });
  if (originalClaudeFile === undefined) delete process.env.ALLOYD_CLAUDE_FILE;
  else process.env.ALLOYD_CLAUDE_FILE = originalClaudeFile;
  if (originalCodexGlob === undefined) delete process.env.ALLOYD_CODEX_GLOB;
  else process.env.ALLOYD_CODEX_GLOB = originalCodexGlob;
  if (originalConfig === undefined) delete process.env.ALLOYD_CONFIG;
  else process.env.ALLOYD_CONFIG = originalConfig;
  if (originalHome === undefined) delete process.env.ALLOYD_HOME;
  else process.env.ALLOYD_HOME = originalHome;
});

test("routes hot Claude usage to the equal-band Codex model from usage files", async () => {
  writeUsage(95, 10);

  const result = await runDispatch({
    role: "planner",
    brief: BRIEF,
    dryRun: true,
    probe: false,
    driver: null,
    staleness: false,
    verify: () => ({ ok: true, reason: "" }),
  });

  assert.equal(result.ok, true);
  assert.ok(result.route);
  assert.equal(result.route.vendor, "codex");
  assert.equal(result.route.model, "gpt-6.2-sol");
  assert.match(result.reason, /substituting/);
  assert.match(result.command, /codex exec/);
  assert.match(result.command, /gpt-6\.2-sol/);
});

test("keeps the planner on Claude when both file-backed meters are cool", async () => {
  writeUsage(10, 10);

  const result = await runDispatch({
    role: "planner",
    brief: BRIEF,
    dryRun: true,
    probe: false,
    driver: null,
    staleness: false,
    verify: () => ({ ok: true, reason: "" }),
  });

  assert.equal(result.ok, true);
  assert.ok(result.route);
  assert.equal(result.route.vendor, "claude");
  assert.equal(result.route.model, "claude-opus-5-6");
});

test("a TTL-stale file reading is carried while its window has not reset", () => {
  writeUsage(30, 10);
  const old = Date.now() / 1000 - 3600;
  writeFileSync(claudeFile, JSON.stringify({
    ts: old,
    rate_limits: { five_hour: { used_percentage: 30, resets_at: new Date(Date.now() + 3_600_000).toISOString() } },
  }));
  const { claude } = readUsageNow();
  assert.equal(claude.stale, false);
  assert.equal(claude.carried, true);
});

test("the newest Codex reading wins over the newest file, and an expired one reads 0%", () => {
  writeUsage(30, 100); // the current reading, in rollout-x
  const older = join(dir, "sessions", "2026", "07", "15", "rollout-older.jsonl");
  const now = Date.now();
  writeFileSync(older, `${JSON.stringify({
    timestamp: new Date(now - 7_200_000).toISOString(),
    payload: { rate_limits: { primary: { used_percent: 90, resets_at: new Date(now - 60_000).toISOString() } } },
  })}\n`);
  utimesSync(older, now / 1000 + 60, now / 1000 + 60);
  try {
    assert.equal(readUsageNow().codex.windows[0]?.usedPercent, 100);
    rmSync(rolloutFile);
    const { codex } = readUsageNow();
    assert.equal(codex.windows[0]?.usedPercent, 0);
    assert.equal(codex.stale, false);
  } finally {
    rmSync(older);
  }
});

test("a Codex refusal in another session file routes Codex work to Claude", async () => {
  writeUsage(20, 66);
  const refused = join(dir, "sessions", "2026", "07", "15", "rollout-refused.jsonl");
  const timestamp = new Date(Date.now() + 1000).toISOString();
  writeFileSync(refused, [
    { timestamp, payload: { rate_limits: { limit_id: "premium", primary: null, secondary: null } } },
    { timestamp, payload: { type: "task_complete", error: { message: "You’ve hit your usage limit. Try again later.", codex_error_info: "usage_limit_exceeded" } } },
  ].map((line) => JSON.stringify(line)).join("\n"));
  try {
    const usage = readUsageNow();
    assert.deepEqual(usage.codex.windows.map((w) => w.usedPercent), [100]);
    assert.ok(!usage.codex.stale); // unset on a fresh reading
    const result = await runDispatch({ role: "builder", brief: BRIEF, dryRun: true, probe: false, driver: null, staleness: false, verify: () => ({ ok: true, reason: "" }) });
    assert.equal(result.route?.vendor, "claude", result.reason);
  } finally {
    rmSync(refused, { force: true });
  }
});

test("with no reading, the newest refusal blocks Codex, then it reads 0% without a probe", () => {
  rmSync(rolloutFile, { force: true });
  const ts = Math.floor(Date.now() / 1000);
  const refuse = (name: string, at: number, message: string): string => {
    const path = join(dir, "sessions", "2026", "07", "15", name);
    writeFileSync(path, JSON.stringify({ timestamp: new Date(at * 1000).toISOString(), payload: { type: "task_complete", error: { message, codex_error_info: "usage_limit_exceeded" } } }));
    utimesSync(path, at, at);
    return path;
  };
  // The older refusal is read last (files go newest first) and must not win.
  const files = [refuse("rollout-new.jsonl", ts, "Try again later."), refuse("rollout-old.jsonl", ts - 1800, "Try again later.")];
  try {
    assert.deepEqual(readUsageNow(ts + 10).codex.windows, [{ usedPercent: 100, resetsAt: ts + 3600 }]);
    const after = readUsageNow(ts + 3601).codex;
    assert.deepEqual([after.windows.map((w) => w.usedPercent), after.stale], [[0], false]);
  } finally {
    for (const file of files) rmSync(file, { force: true });
  }
});

test("a probe that Codex refuses still updates the reading", async () => {
  rmSync(rolloutFile, { force: true });
  const bin = join(dir, "bin");
  const home = join(dir, "user");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "auth.json"), "{}");
  const refused = join(dir, "sessions", "2026", "07", "15", "rollout-probe.jsonl");
  const line = JSON.stringify({ timestamp: new Date().toISOString(), payload: { type: "task_complete", error: { message: "Try again later.", codex_error_info: "usage_limit_exceeded" } } });
  writeFileSync(join(bin, "codex"), `#!/bin/sh\necho '${line}' > "${refused}"\nexit 1\n`);
  chmodSync(join(bin, "codex"), 0o755);
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.HOME = home;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.equal(readUsageNow().codex.stale, true, "no reading before the probe");
    assert.deepEqual((await readUsage({ probe: true })).codex.windows.map((w) => w.usedPercent), [100]);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(refused, { force: true });
  }
});
