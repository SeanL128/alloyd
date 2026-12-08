import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capOutput, carryForward, extractFileChanges, extractFinalMessage, prepareDispatch, runDispatch, type DispatchOptions } from "./pipeline.ts";
import type { VendorUsage } from "./usage.ts";

// Every test runs against a fixture config and a temp ALLOYD_HOME, so nothing
// reads the user's ~/.claude/alloyd/active.json or writes logs there. Both are
// read lazily by pipeline.ts, so setting them here (after import) works.
const dir = mkdtempSync(join(tmpdir(), "alloyd-pipeline-"));
const CONFIG = {
  roles: {
    planner: { vendor: "claude", model: "claude-sonnet-5-5", effort: "high" },
    builder: { vendor: "codex", model: "gpt-6.2-sol", effort: "medium" },
    reviewer: { vendor: "claude", model: "claude-opus-5-5", effort: "high", write: false, prefer: "other" },
  },
  bands: [
    { name: "frontier", models: { claude: "claude-opus-5-5", codex: "gpt-6.2-sol" } },
    { name: "value", models: { claude: "claude-sonnet-5-5", codex: "gpt-6.1-terra" } },
    { name: "cheap", models: { claude: "claude-haiku-5-5", codex: "gpt-6-luna" } },
  ],
  dispatch: {
    claude: "claude -p --output-format json --model {model} --effort {effort}",
    codex: "codex exec --skip-git-repo-check --sandbox workspace-write --json -m {model} -c model_reasoning_effort={effort}",
  },
};
writeFileSync(join(dir, "config.json"), JSON.stringify(CONFIG));
process.env.ALLOYD_CONFIG = join(dir, "config.json");
process.env.ALLOYD_HOME = join(dir, "home");
// Grounding injects the cwd's git map, which changes with the repo; the two
// grounding tests below turn it back on.
process.env.ALLOYD_NO_GROUNDING = "1";
delete process.env.ALLOYD_DRIVER;

after(() => rmSync(dir, { recursive: true, force: true }));

const BRIEF = {
  goal: "Ship MCP",
  files: ["src/pipeline.ts", "src/mcp.ts"],
  constraints: "Use the shared pipeline",
  acceptance: "Tests pass",
};

const UNKNOWN_USAGE: { claude: VendorUsage; codex: VendorUsage } = {
  claude: { vendor: "claude", windows: [], freshnessTs: 0, stale: true },
  codex: { vendor: "codex", windows: [], freshnessTs: 0, stale: true },
};

function usageAt(claude: number, codex: number): { claude: VendorUsage; codex: VendorUsage } {
  const now = Date.now() / 1000;
  const reading = (vendor: "claude" | "codex", usedPercent: number): VendorUsage => ({
    vendor,
    windows: [{ usedPercent, resetsAt: now + 3600 }],
    freshnessTs: now,
    stale: false,
  });
  return { claude: reading("claude", claude), codex: reading("codex", codex) };
}

const EXPECTED_ARGV = ["codex", "exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "--json", "-m", "gpt-6.2-sol", "-c", "model_reasoning_effort=medium"];
const EXPECTED_PROMPT = `## Goal
Ship MCP

## Files
- src/pipeline.ts
- src/mcp.ts

Read the files above first — they are the scope of this task. Only look beyond them if one of them references something not listed here.

## Constraints
Use the shared pipeline

## Acceptance criteria
Tests pass`;

// The common test options: fixture usage, no driver guard, no `codex debug models`.
function opts(extra: Partial<DispatchOptions> = {}): DispatchOptions {
  return { role: "builder", brief: BRIEF, usage: UNKNOWN_USAGE, driver: null, staleness: false, verify: () => ({ ok: true, reason: "" }), ...extra };
}

test("dry run returns argv and stdin prompt without executing", async () => {
  let executed = false;
  const result = await runDispatch(opts({
    dryRun: true,
    exec: async () => {
      executed = true;
      return { output: "should not run", exitCode: 0 };
    },
  }));

  assert.equal(executed, false);
  assert.equal(result.ok, true);
  assert.equal(result.command, EXPECTED_ARGV.join(" "));
  assert.equal(result.route?.vendor, "codex");
  assert.equal(result.reason, "usage unknown → static policy");
  assert.equal(result.output, undefined);
});

test("preflight refusal surfaces the reason and skips execution", async () => {
  let executed = false;
  const result = await runDispatch(opts({
    verify: () => ({ ok: false, reason: "OPENAI_API_KEY is set — dispatch would bill the API key, not the subscription; unset it" }),
    exec: async () => {
      executed = true;
      return { output: "should not run", exitCode: 0 };
    },
  }));

  assert.equal(executed, false);
  assert.equal(result.ok, false);
  assert.equal(result.command, "");
  assert.equal(result.error, "OPENAI_API_KEY is set — dispatch would bill the API key, not the subscription; unset it");
});

test("executed child gets argv, the prompt on stdin, route context, dispatch marker and limits", async () => {
  let call: Record<string, unknown> | undefined;
  const result = await runDispatch(opts({
    exec: async (argv, options) => {
      call = {
        argv,
        input: options.input,
        cwd: options.cwd,
        timeout: options.timeout,
        dispatch: options.env.ALLOYD_DISPATCH,
        vendor: options.route.vendor,
        reason: options.reason,
      };
      return { output: "child output\nchild warning\n", exitCode: 0 };
    },
  }));

  assert.deepEqual(call, {
    argv: EXPECTED_ARGV,
    input: EXPECTED_PROMPT,
    cwd: process.cwd(),
    timeout: 30 * 60 * 1000,
    dispatch: "1",
    vendor: "codex",
    reason: "usage unknown → static policy",
  });
  assert.equal(result.ok, true);
  assert.equal(result.output, "child output\nchild warning\n");
  assert.equal(result.exitCode, 0);
  assert.ok(result.logFile?.startsWith(join(dir, "home", "logs")), String(result.logFile));
});

test("a cwd option is where the child runs and is echoed in the result", async () => {
  let cwd: string | undefined;
  const result = await runDispatch(opts({
    cwd: dir,
    exec: async (_argv, options) => {
      cwd = options.cwd;
      return { output: "ok", exitCode: 0 };
    },
  }));
  assert.equal(cwd, dir);
  assert.equal(result.cwd, dir);
});

test("nonzero child exit is returned without throwing", async () => {
  const result = await runDispatch(opts({ exec: async () => ({ output: "failure details\n", exitCode: 7 }) }));

  assert.equal(result.ok, false);
  assert.equal(result.output, "failure details\n");
  assert.equal(result.error, "dispatch command exited with code 7");
  assert.equal(result.exitCode, 7);
});

test("zero exit with empty output is reported as failure", async () => {
  const result = await runDispatch(opts({ exec: async () => ({ output: "", exitCode: 0 }) }));

  assert.equal(result.ok, false);
  assert.equal(result.error, "dispatch exited 0 but produced no final message (killed or crashed silently?)");
  assert.equal(result.exitCode, 1);
});

test("dispatch failure preserves captured partial output", async () => {
  const result = await runDispatch(opts({
    exec: async () => {
      throw Object.assign(new Error("spawn timeout"), { output: "partial…" });
    },
  }));

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /spawn timeout/);
  assert.equal(result.output, "partial…");
  assert.ok(result.logFile);
});

test("dispatch failure without captured output leaves output undefined", async () => {
  const result = await runDispatch(opts({
    exec: async () => {
      throw new Error("spawn timeout");
    },
  }));

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /spawn timeout/);
  assert.equal(result.output, undefined);
});

test("runDispatch awaits injected execution", async () => {
  let released = false;
  const result = await runDispatch(opts({
    exec: async () => {
      await Promise.resolve();
      released = true;
      return { output: "done", exitCode: 0 };
    },
  }));

  assert.equal(released, true);
  assert.equal(result.output, "done");
});

test("prepareDispatch builds argv and prompt without executing", async () => {
  const prepared = await prepareDispatch(opts());
  assert.ok(!("ok" in prepared));
  if ("ok" in prepared) return;
  assert.deepEqual(prepared.argv, EXPECTED_ARGV);
  assert.equal(prepared.prompt, EXPECTED_PROMPT);
});

test("a route that lands on the driving vendor returns keep-in-session without running", async () => {
  let executed = false;
  const result = await runDispatch(opts({
    role: "planner",
    driver: "claude",
    exec: async () => {
      executed = true;
      return { output: "x", exitCode: 0 };
    },
  }));
  assert.equal(executed, false);
  assert.equal(result.ok, false);
  assert.equal(result.keepInSession, true);
  assert.match(result.error ?? "", /keep this in-session/);
});

test("prefer:other moves a role off the driver and keeps write:false read-only", async () => {
  const prepared = await prepareDispatch(opts({ role: "reviewer", driver: "claude", usage: usageAt(10, 10) }));
  assert.ok(!("ok" in prepared));
  if ("ok" in prepared) return;
  assert.equal(prepared.route.vendor, "codex");
  assert.equal(prepared.route.model, "gpt-6.2-sol");
  assert.match(prepared.reason, /non-driving vendor/);
  assert.equal(prepared.argv[prepared.argv.indexOf("--sandbox") + 1], "read-only");
});

test("prefer:other stays on the driver when the other vendor is hot (guard then refuses)", async () => {
  const result = await prepareDispatch(opts({ role: "reviewer", driver: "claude", usage: usageAt(10, 90) }));
  assert.ok("ok" in result);
  if (!("ok" in result)) return;
  assert.equal(result.keepInSession, true);
  assert.match(result.reason, /codex is hot/);
});

test("forceVendor substitutes the equal-band peer", async () => {
  const prepared = await prepareDispatch(opts({ role: "planner", forceVendor: "codex" }));
  assert.ok(!("ok" in prepared));
  if ("ok" in prepared) return;
  assert.equal(prepared.route.model, "gpt-6.1-terra");
  assert.match(prepared.reason, /forced to codex/);
});

test("extractFinalMessage reads Claude JSON output", () => {
  assert.equal(extractFinalMessage("claude", '{"result":"final answer"}'), "final answer");
});

test("extractFinalMessage reads the last Codex agent message and survives a bad line", () => {
  const output = [
    '{"type":"item.completed","item":{"type":"agent_message","text":"first"}}',
    "not json {",
    '{"msg":{"type":"agent_message","message":"final answer"}}',
  ].join("\n");
  assert.equal(extractFinalMessage("codex", output), "final answer");
});

test("extractFinalMessage falls back to non-JSON output", () => {
  assert.equal(extractFinalMessage("codex", "plain terminal output"), "plain terminal output");
});

test("extractFinalMessage falls back when Claude result is not a string", () => {
  assert.equal(extractFinalMessage("claude", '{"result":42}'), '{"result":42}');
});

test("extractFileChanges collects file_change paths only", () => {
  const output = [
    '{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"src/a.ts","kind":"update"},{"path":"src/b.ts","kind":"add"}]}}',
    '{"type":"item.completed","item":{"type":"command_execution","command":"sed -i x src/c.ts"}}',
    '{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"src/a.ts","kind":"update"}]}}',
    "garbage",
  ].join("\n");
  assert.deepEqual(extractFileChanges(output), ["src/a.ts", "src/b.ts"]);
});

test("capOutput keeps head and tail and names the omitted bytes and the log", () => {
  assert.equal(capOutput("short", "/l", 100), "short");
  const text = `${"a".repeat(60)}${"z".repeat(60)}`;
  const capped = capOutput(text, "/tmp/x.log", 40);
  assert.ok(capped.startsWith("a".repeat(20)));
  assert.ok(capped.endsWith("z".repeat(20)));
  assert.match(capped, /80 bytes omitted \(full output: \/tmp\/x\.log\)/);
});

test("carryForward keeps a TTL-stale reading until its window resets", () => {
  const now = 1_000_000;
  const stale = (resetsAt: number): VendorUsage => ({ vendor: "codex", windows: [{ usedPercent: 40, resetsAt }], freshnessTs: now - 3600, stale: true });
  assert.deepEqual(carryForward(stale(now + 60), now), { ...stale(now + 60), stale: false, carried: true });
  assert.equal(carryForward(stale(now - 1), now).stale, true);
  assert.equal(carryForward({ ...UNKNOWN_USAGE.codex }, now).stale, true);
});

test("dispatch extracts the final message from stdout, ignoring stderr in combined output", async () => {
  const stdout = '{"msg":{"type":"agent_message","message":"final answer"}}';
  const result = await runDispatch(opts({
    // Combined output has trailing stderr noise that is not JSON; extraction
    // must read stdout only, or JSON.parse throws and collapses to raw.
    exec: async () => ({ output: `${stdout}\nWARN: codex wrote to stderr\n`, stdout, exitCode: 0 }),
  }));

  assert.equal(result.output, "final answer");
});

test("dispatch CLI dry run prints the route and command without running the vendor CLI", () => {
  const cliDir = mkdtempSync(join(tmpdir(), "alloyd-cli-"));
  try {
    const bin = join(cliDir, "bin");
    const briefPath = join(cliDir, "brief.json");
    mkdirSync(bin);
    mkdirSync(join(cliDir, ".claude"));
    for (const name of ["claude", "codex"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\necho vendor-cli-must-not-run >&2\nexit 99\n");
      chmodSync(join(bin, name), 0o755);
    }
    writeFileSync(briefPath, JSON.stringify(BRIEF));

    const child = spawnSync(process.execPath, ["src/dispatch-cli.ts", "planner", "--brief", briefPath, "--dry-run", "--no-probe"], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: cliDir, PATH: bin },
      encoding: "utf8",
    });

    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /^→ planner: claude\/claude-sonnet-5-5 \(high\) in .+ — usage unknown → static policy\n/);
    assert.match(child.stdout, /claude -p --output-format json --model claude-sonnet-5-5 --effort high/);
    assert.doesNotMatch(child.stderr, /vendor-cli-must-not-run/);
  } finally {
    rmSync(cliDir, { recursive: true, force: true });
  }
});

test("MCP stdio server lists its tools and reports its package version", () => {
  const input = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pipeline-test", version: "1.0.0" } },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dispatch_cancel", arguments: { job_id: "nope" } } }),
    "",
  ].join("\n");

  const child = spawnSync(process.execPath, ["src/mcp.ts"], { cwd: process.cwd(), input, encoding: "utf8", timeout: 10_000 });

  assert.equal(child.status, 0, child.stderr);
  const messages = child.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.notEqual(messages.find((message) => message.id === 1).result.serverInfo.version, "0.0.0");
  const listed = messages.find((message) => message.id === 2);
  assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), ["dispatch", "dispatch_result", "dispatch_cancel", "status", "suggest_role"]);
  const cancel = messages.find((message) => message.id === 3);
  assert.equal(cancel.result.isError, true);
  assert.match(cancel.result.content[0].text, /unknown job: nope/);
});

test("dispatch appends the repository-map grounding pack when enabled", async () => {
  delete process.env.ALLOYD_NO_GROUNDING;
  try {
    const prepared = await prepareDispatch(opts());
    assert.ok(!("ok" in prepared));
    if ("ok" in prepared) return;
    assert.match(prepared.prompt, /## Repository map/);
  } finally {
    process.env.ALLOYD_NO_GROUNDING = "1";
  }
});

test("ALLOYD_NO_GROUNDING omits the grounding pack from the prompt", async () => {
  const prepared = await prepareDispatch(opts());
  assert.ok(!("ok" in prepared));
  if ("ok" in prepared) return;
  assert.doesNotMatch(prepared.prompt, /## Repository map/);
});
