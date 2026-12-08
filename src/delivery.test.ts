import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeHeld, deliverableJobs } from "./agent-job.ts";
import { jobsDir, readJob, writeJob, type JobRecord } from "./jobs.ts";
import type { VendorUsage } from "./usage.ts";

const dir = mkdtempSync(join(tmpdir(), "alloyd-delivery-"));
process.env.ALLOYD_HOME = dir;
after(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => rmSync(jobsDir(), { recursive: true, force: true }));

const now = () => Date.now() / 1000;
const claude = (used: number | null): VendorUsage =>
  used === null
    ? { vendor: "claude", windows: [], freshnessTs: 0, stale: true }
    : { vendor: "claude", windows: [{ usedPercent: used, resetsAt: now() + 3600 }], freshnessTs: now(), stale: false };
const usage = (used: number | null) => ({ claude: claude(used), codex: claude(10) as VendorUsage });

function record(id: string, patch: Partial<JobRecord>): JobRecord {
  const r: JobRecord = {
    id,
    session: "s1",
    source: "agent",
    role: "grunt",
    vendor: "codex",
    model: "gpt-6.1-terra",
    effort: "medium",
    status: "done",
    startedAt: Date.now(),
    cwd: dir,
    logFile: join(dir, `${id}.log`),
    subagentType: "grunt",
    ...patch,
  };
  writeJob(r);
  return r;
}

test("claudeHeld: unknown reading is held, hot window is held, cool passes", () => {
  assert.match(claudeHeld(claude(null), 95) ?? "", /no current reading/);
  assert.match(claudeHeld(claude(96), 95) ?? "", /96% \(hold 95%/);
  assert.equal(claudeHeld(claude(40), 95), undefined);
});

test("deliverableJobs returns only this session's finished, undelivered agent jobs", () => {
  const report = join(dir, "r1.md");
  writeFileSync(report, "report\n");
  record("a1", { reportFile: report, files: ["x.ts", "y.ts"], verify: { command: "npm test", exitCode: 0 } });
  record("a2", { delivered: true });
  record("a3", { session: "other" });
  record("a4", { source: "mcp" });
  record("a5", { status: "running", pid: process.pid });
  record("a6", { status: "failed", reportFile: join(dir, "missing.md") });

  const { deliver, pending } = deliverableJobs("s1", { usage: usage(10), holdPercent: 95 });
  assert.equal(pending, 1);
  assert.deepEqual(deliver.map((d) => d.id), ["a1", "a6"]);
  const a1 = deliver[0]!;
  assert.equal(a1.reportFile, report);
  assert.equal(a1.fileCount, 2);
  assert.equal(a1.verifyExit, 0);
  assert.equal(a1.verifySkipped, false);
  assert.equal(deliver[1]!.reportFile, undefined, "a report path that does not exist is dropped");
  assert.equal(deliver[1]!.fallback, undefined, "no fallbackOk, no fallback");
});

test("a dead running job surfaces as lost, without a fallback", () => {
  record("b1", { status: "running", pid: 2 ** 22 + 12345 });
  const { deliver, pending } = deliverableJobs("s1", { usage: usage(10), holdPercent: 95 });
  assert.equal(pending, 0);
  assert.equal(deliver[0]?.status, "lost");
  assert.equal(deliver[0]?.fallback, undefined);
  assert.equal(readJob("b1")?.status, "lost");
});

test("a fallback-eligible failure carries the original call and the hold verdict", () => {
  const specFile = join(dir, "c1.spec.json");
  writeFileSync(specFile, JSON.stringify({ call: { subagentType: "reviewer", prompt: "Review it.", description: "review", cwd: dir } }));
  record("c1", { status: "failed", fallbackOk: true, specFile, subagentType: "reviewer", role: "reviewer" });

  const cool = deliverableJobs("s1", { usage: usage(30), holdPercent: 95 }).deliver[0]!;
  assert.deepEqual(cool.fallback, { subagentType: "reviewer", prompt: "Review it.", description: "review", cwd: undefined, held: undefined });

  const hot = deliverableJobs("s1", { usage: usage(97), holdPercent: 95 }).deliver[0]!;
  assert.match(hot.fallback?.held ?? "", /97%/);
});

test("claimDelivery: exactly one claim wins, and the record is marked", async () => {
  const { claimDelivery } = await import("./jobs.ts");
  record("d1", {});
  assert.equal(claimDelivery("d1"), true);
  assert.equal(claimDelivery("d1"), false);
  assert.equal(readJob("d1")?.delivered, true);
});

test("a worktree job's fallback re-runs in its worktree", () => {
  const specFile = join(dir, "e1.spec.json");
  writeFileSync(specFile, JSON.stringify({ call: { subagentType: "grunt", prompt: "p", cwd: dir, isolation: "worktree" } }));
  record("e1", { status: "failed", fallbackOk: true, specFile, worktree: { path: "/wt/e1", branch: "alloyd/e1" } });
  assert.equal(deliverableJobs("s1", { usage: usage(10), holdPercent: 95 }).deliver[0]?.fallback?.cwd, "/wt/e1");
});
