import { test } from "node:test";
import assert from "node:assert/strict";
import { probeArgv, probeVendor } from "./probe.ts";

test("probeArgv pins the probe argv for each vendor with the given model", () => {
  assert.deepEqual(probeArgv("claude", "claude-haiku-5-5"), ["claude", ["-p", "--model", "claude-haiku-5-5", "reply with only: ok"]]);
  assert.deepEqual(probeArgv("codex", "gpt-6-luna"), ["codex", ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-m", "gpt-6-luna", "reply with only: ok"]]);
});

test("probeVendor runs the probe argv through the injected exec", async () => {
  let call: [string, string[]] | undefined;
  assert.equal(await probeVendor("codex", "gpt-6-luna", async (cmd, args) => {
    call = [cmd, args];
  }), true);
  assert.deepEqual(call, probeArgv("codex", "gpt-6-luna"));
});

test("probeVendor fails soft when an injected exec rejects", async () => {
  const failingExec = async (): Promise<void> => {
    throw new Error("probe failed");
  };
  assert.equal(await probeVendor("claude", "claude-haiku-5-5", failingExec), false);
  assert.equal(await probeVendor("codex", "gpt-6-luna", failingExec), false);
});
