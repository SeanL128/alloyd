import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// runAgentJob end to end against a fake vendor (no real CLI runs). The fixture
// config's codex template points at fake.mjs; the route's model picks its mode.
const dir = mkdtempSync(join(tmpdir(), "alloyd-runner-"));
const home = join(dir, "home");
const work = join(dir, "work"); // not a git repo: no snapshot, no diff
mkdirSync(work, { recursive: true });
const repo = join(dir, "repo"); // a git repo, so the tree snapshot works
mkdirSync(repo, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: repo });
writeFileSync(join(repo, "a.txt"), "a\n");
writeFileSync(join(dir, "fake.mjs"), `
let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
  if (process.argv[2] === "slow") setTimeout(() => {}, 30_000);
  else if (process.argv[2] === "fail") process.exit(3);
  else if (process.argv[2] === "patch-fail") {
    console.log(JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path: "a.txt" }] } }));
    process.exit(3);
  }
  else if (process.argv[2] === "shell-fail") {
    console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "sed -i x /tmp/elsewhere.js" } }));
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "flagged for risk" } }));
    process.exit(3);
  }
  else if (process.argv[2] === "shell-cut") {
    console.log(JSON.stringify({ type: "item.started", item: { id: "item_1", type: "command_execution", status: "in_progress" } }));
    process.exitCode = 3;
  }
  else if (process.argv[2] === "long" || process.argv[2] === "huge") {
    const pad = "x".repeat(process.argv[2] === "long" ? 10_000 : 20_000);
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "START" + pad + "MIDDLE" + pad + "END" } }));
  }
  else if (process.argv[2] === "stream-fail") {
    for (let i = 0; i < 400; i++) console.log(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "step " + i } }));
    process.exitCode = 3;
  }
  else console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "fake report: " + input.length } }));
});
`);
writeFileSync(join(dir, "config.json"), JSON.stringify({
  roles: {},
  bands: [{ name: "b", models: { codex: "fast" } }],
  dispatch: { claude: "claude {model} {effort}", codex: `node ${join(dir, "fake.mjs")} {model} {effort}` },
}));
process.env.ALLOYD_HOME = home;
process.env.ALLOYD_CONFIG = join(dir, "config.json");
process.env.ALLOYD_NO_GROUNDING = "1";

const { deliverableJobs, runAgentJob } = await import("./agent-job.ts");
const { snapshotTree } = await import("./pipeline.ts");
const { cancelJob, createJob, isAlive, listJobs, readJob, reserveSlot, updateJob } = await import("./jobs.ts");

after(() => rmSync(dir, { recursive: true, force: true }));

function setup(id: string, model: string, session?: string, cwd = work, verify?: string, write = true): void {
  mkdirSync(join(home, "jobs"), { recursive: true });
  const specFile = join(home, "jobs", `${id}.spec.json`);
  writeFileSync(specFile, JSON.stringify({
    call: { subagentType: "grunt", prompt: "do the thing", cwd },
    route: { role: "grunt", vendor: "codex", model, effort: "medium", write },
    role: "grunt",
    write,
    runCwd: cwd,
    snapshot: snapshotTree(cwd),
    verify,
  }));
  createJob({
    id, session, source: "agent", role: "grunt", vendor: "codex", model, effort: "medium", status: "starting", startedAt: Date.now(),
    cwd, logFile: join(home, "logs", `${id}.log`), reportFile: join(home, "reports", `${id}.md`), specFile,
  });
  mkdirSync(join(home, "reports"), { recursive: true });
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("a normal run records the vendor pid, writes the report, marks done and frees the slot", async () => {
  const id = `${Date.now().toString(36)}-ok`;
  setup(id, "fast");
  assert.equal(reserveSlot(id, 1), 0);
  await runAgentJob(id);
  const record = readJob(id);
  assert.equal(record?.status, "done", String(record?.error));
  assert.ok(record?.vendorPid && record.vendorPidStart && record.pidStart);
  assert.notEqual(record.vendorPidStart, "unconfirmed", "the second write confirms the vendor pid");
  assert.match(readFileSync(record!.reportFile!, "utf8"), /no tests run[\s\S]*fake report: \d+/);
  assert.equal(existsSync(join(home, "slots", "0")), false);
});

test("a report keeps a review-length message whole, and cuts past 32 KB or a raw stream past 6 KB", async () => {
  const report = async (model: string): Promise<string> => {
    const id = `${Date.now().toString(36)}-${model}`;
    setup(id, model, undefined, work, undefined, false);
    await runAgentJob(id);
    return readFileSync(readJob(id)!.reportFile!, "utf8");
  };
  const long = await report("long");
  assert.match(long, /STARTx+MIDDLEx+END/);
  assert.doesNotMatch(long, /bytes omitted/);
  const huge = await report("huge");
  assert.match(huge, /START[\s\S]*… 7246 bytes omitted \(full output: [\s\S]*END/); // 40,014 - 32,768
  const stream = await report("stream-fail");
  const log = readFileSync(/full output: (.+?)\)/.exec(stream)![1]!, "utf8");
  assert.match(stream, new RegExp(`… ${Buffer.byteLength(log) - 6144} bytes omitted`));
});

test("a record cancelled before the runner starts never runs the vendor", async () => {
  const id = `${Date.now().toString(36)}-pre`;
  setup(id, "fast");
  cancelJob(id);
  await runAgentJob(id);
  const record = readJob(id);
  assert.equal(record?.status, "cancelled");
  assert.equal(record?.vendorPid, undefined);
  assert.equal(existsSync(record!.reportFile!), false);
});

test("a cancel mid-run kills runner and vendor and stays cancelled", async () => {
  const id = `${Date.now().toString(36)}-mid`;
  setup(id, "slow");
  // A separate detached runner: in-process, record.pid would be this test's group.
  const runner = spawn(process.execPath, ["src/dispatch-cli.ts", "run-agent", id], { detached: true, stdio: "ignore", env: process.env });
  try {
    await until(() => Boolean(readJob(id)?.vendorPid));
    const { pid, vendorPid } = readJob(id)!;
    assert.equal(cancelJob(id)?.status, "cancelled");
    await until(() => !isAlive(pid) && !isAlive(vendorPid));
    assert.equal(readJob(id)?.status, "cancelled");
  } finally {
    runner.kill("SIGKILL");
  }
});

test("a failure with no snapshot says why it was not re-run on Claude", async () => {
  const id = `${Date.now().toString(36)}-fail`;
  setup(id, "fail", "s-fail");
  await runAgentJob(id);
  const record = readJob(id);
  assert.equal(record?.status, "failed");
  assert.equal(record?.fallbackOk, false);
  assert.match(String(record?.noFallback), /could not snapshot the working tree/);
  const [item] = deliverableJobs("s-fail", { holdPercent: 95 }).deliver;
  assert.equal(item?.fallback, undefined);
  assert.match(String(item?.noFallback), /could not snapshot/);
});

test("a failure with no commands and an unchanged tree falls back to Claude", async () => {
  const id = `${Date.now().toString(36)}-fb`;
  setup(id, "fail", "s-fb", repo);
  await runAgentJob(id);
  const record = readJob(id);
  assert.equal(record?.status, "failed");
  assert.equal(record?.fallbackOk, true, String(record?.noFallback));
});

test("a failure after shell commands is not re-run on Claude, and the report counts them", async () => {
  // The edit may have landed outside the repo (/tmp under workspace-write), where no snapshot sees it.
  const id = `${Date.now().toString(36)}-sh`;
  setup(id, "shell-fail", "s-sh", repo);
  await runAgentJob(id);
  const record = readJob(id);
  assert.equal(record?.status, "failed");
  assert.equal(record?.fallbackOk, false);
  assert.match(String(record?.noFallback), /ran 1 shell command/);
  assert.match(readFileSync(record!.reportFile!, "utf8"), /0 file\(s\) patched · 1 shell command\(s\)/);
  assert.equal(deliverableJobs("s-sh", { holdPercent: 95 }).deliver[0]?.fallback, undefined);
});

test("a failed job more than a day old is delivered but not re-run", async () => {
  const id = `${Date.now().toString(36)}-od`;
  setup(id, "fail", "s-od", repo);
  await runAgentJob(id);
  assert.ok(deliverableJobs("s-od", { holdPercent: 95 }).deliver[0]?.fallback, "fresh: re-run");
  updateJob(id, { startedAt: Date.now() - 25 * 3600_000 });
  const [item] = deliverableJobs("s-od", { holdPercent: 95 }).deliver;
  assert.equal(item?.fallback, undefined);
  assert.match(String(item?.noFallback), /more than a day old/);
});

test("a failure in the middle of a shell command is not re-run on Claude", async () => {
  const id = `${Date.now().toString(36)}-sc`;
  setup(id, "shell-cut", "s-sc", repo);
  await runAgentJob(id);
  assert.equal(readJob(id)?.fallbackOk, false);
  assert.equal(deliverableJobs("s-sc", { holdPercent: 95 }).deliver[0]?.fallback, undefined);
});

test("a read-only failure falls back to Claude whatever it ran, and the report names the vendor's error", async () => {
  const id = `${Date.now().toString(36)}-ro`;
  setup(id, "shell-fail", "s-ro", work, undefined, false);
  await runAgentJob(id);
  const record = readJob(id);
  assert.equal(record?.status, "failed");
  assert.equal(record?.fallbackOk, true, String(record?.noFallback));
  assert.match(String(record?.error), /exited with code 3: flagged for risk/);
  assert.match(readFileSync(record!.reportFile!, "utf8"), /FAILED: dispatch command exited with code 3: flagged for risk/);
  assert.equal(deliverableJobs("s-ro", { holdPercent: 95 }).deliver[0]?.fallback?.subagentType, "grunt");
});

test("a read-only failure that reports a patched file is not re-run", async () => {
  const id = `${Date.now().toString(36)}-rp`;
  setup(id, "patch-fail", "s-rp", work, undefined, false);
  await runAgentJob(id);
  assert.equal(readJob(id)?.fallbackOk, false);
  assert.equal(deliverableJobs("s-rp", { holdPercent: 95 }).deliver[0]?.fallback, undefined);
});

test("a verify shell is on the record, and a read stops it once its runner is SIGKILLed", async () => {
  const id = `${Date.now().toString(36)}-orphan`;
  setup(id, "fast", undefined, work, "sleep 30");
  const runner = spawn(process.execPath, ["src/dispatch-cli.ts", "run-agent", id], { detached: true, stdio: "ignore", env: process.env });
  const command = (pid: number): string => {
    try {
      return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  let verifyPid = 0;
  try {
    // The fake vendor exits at once; then the post-verify shell takes the record's vendor pid.
    await until(() => {
      const record = readJob(id);
      if (!record?.vendorPid || !command(record.vendorPid).includes("sleep 30")) return false;
      verifyPid = record.vendorPid; // kept for cleanup even if it never confirms
      return Boolean(record.vendorPidStart) && record.vendorPidStart !== "unconfirmed";
    });
    runner.kill("SIGKILL"); // no SIGTERM handler runs: the verify shell's own group lives on
    await until(() => !isAlive(runner.pid));
    assert.equal(isAlive(verifyPid), true);
    const record = listJobs().find((r) => r.id === id);
    assert.equal(record?.status, "lost");
    assert.match(String(record?.error), /sent its vendor SIGTERM/);
    await until(() => !isAlive(verifyPid));
  } finally {
    runner.kill("SIGKILL");
    if (verifyPid) try { process.kill(-verifyPid, "SIGKILL"); } catch {}
  }
});
