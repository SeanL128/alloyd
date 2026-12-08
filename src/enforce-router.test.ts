import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// The hook is a stdin script; run it the way Claude Code does.
function denied(command: string): boolean {
  const env = { ...process.env };
  delete env.ALLOYD_DISPATCH;
  const child = spawnSync(process.execPath, ["hooks/enforce-router.mjs"], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8",
    env,
  });
  return child.stdout.includes('"deny"');
}

const CODEX = ["codex", "exec"].join(" ");
const CLAUDE = ["claude", "-p"].join(" ");

test("real invocations are denied", () => {
  for (const command of [
    `${CODEX} -m x "do it"`,
    `cd /tmp && ${CLAUDE} hi`,
    `FOO=1 ${CODEX} y`,
    `out=$(${CLAUDE} hi)`,
    `out="$(${CODEX} hi)"`,
    `echo a\n${CODEX} b`,
  ]) {
    assert.equal(denied(command), true, command);
  }
});

test("mentions in heredoc bodies and quoted strings pass", () => {
  for (const command of [
    `cat > notes.md <<'EOF'\n${CODEX} is blocked here\nEOF`,
    `python3 - <<EOF\nprint("x")\n${CLAUDE} hi\nEOF\necho done`,
    `git commit -m "docs: never call ${CODEX} directly"`,
    `grep -n '${CLAUDE}' src/*.ts`,
    `echo "a; ${CODEX} b"`,
  ]) {
    assert.equal(denied(command), false, command);
  }
});

test("an invocation after a heredoc is still denied", () => {
  assert.equal(denied(`cat > x <<'EOF'\nhello\nEOF\n${CODEX} go`), true);
});
