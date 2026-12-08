import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// runAgentJob end to end against a fake vendor (no real CLI runs). The fixture
// config's codex template points at fake.mjs; the route's model picks its mode.
const dir = mkdtempSync(join(tmpdir(), "alloyd-runner-"));
const home = join(dir, "home");
const work = join(dir, "work"); // not a git repo: no snapshot, no diff
mkdirSync(work, { recursive: true });
writeFileSync(join(dir, "fake.mjs"), `
let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
  if (process.argv[2] === "slow") setTimeout(() => {}, 30_000);
  else if (process.argv[2] === "fail") process.exit(3);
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
const { cancelJob, createJob, isAlive, readJob, reserveSlot } = await import("./jobs.ts");

after(() => rmSync(dir, { recursive: true, force: true }));

function setup(id: string, model: string, session?: string): void {
  mkdirSync(join(home, "jobs"), { recursive: true });
  const specFile = join(home, "jobs", `${id}.spec.json`);
  writeFileSync(specFile, JSON.stringify({
    call: { subagentType: "grunt", prompt: "do the thing", cwd: work },
    route: { role: "grunt", vendor: "codex", model, effort: "medium" },
    role: "grunt",
    write: true,
    runCwd: work,
  }));
  createJob({
    id, session, source: "agent", role: "grunt", vendor: "codex", model, effort: "medium", status: "starting", startedAt: Date.now(),
    cwd: work, logFile: join(home, "logs", `${id}.log`), reportFile: join(home, "reports", `${id}.md`), specFile,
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
  assert.match(readFileSync(record!.reportFile!, "utf8"), /no tests run[\s\S]*fake report: \d+/);
  assert.equal(existsSync(join(home, "slots", "0")), false);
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
