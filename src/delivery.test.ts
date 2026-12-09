import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeHeld, deliverableJobs, sessionJobs } from "./agent-job.ts";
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

test("a failure with a cancel marker gets no fallback", () => {
  const specFile = join(dir, "x1.spec.json");
  writeFileSync(specFile, JSON.stringify({ call: { subagentType: "grunt", prompt: "Do it.", cwd: dir } }));
  record("x1", { status: "failed", fallbackOk: true, specFile });
  writeFileSync(join(jobsDir(), "x1.cancel"), ""); // the cancel's marker landed after the record was written
  const { deliver } = deliverableJobs("s1", { usage: usage(10), holdPercent: 95 });
  assert.equal(deliver.length, 1, "the failure is still delivered");
  assert.equal(deliver[0]!.fallback, undefined);
  assert.match(deliver[0]!.noFallback ?? "", /cancel/);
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

test("claimDelivery: exactly one claim wins, and the job is not delivered again", async () => {
  const { claimDelivery } = await import("./jobs.ts");
  record("d1", {});
  assert.equal(claimDelivery("d1"), true);
  assert.equal(claimDelivery("d1"), false);
  assert.deepEqual(deliverableJobs("s1").deliver.map((d) => d.id), []); // the marker, not a record write, holds the claim
});

test("a worktree job's fallback re-runs in its worktree", () => {
  const specFile = join(dir, "e1.spec.json");
  writeFileSync(specFile, JSON.stringify({ call: { subagentType: "grunt", prompt: "p", cwd: dir, isolation: "worktree" } }));
  record("e1", { status: "failed", fallbackOk: true, specFile, worktree: { path: "/wt/e1", branch: "alloyd/e1" } });
  assert.equal(deliverableJobs("s1", { usage: usage(10), holdPercent: 95 }).deliver[0]?.fallback?.cwd, "/wt/e1");
});

test("sessionJobs lists this session's agent jobs, active and finished, with dead runners as lost", () => {
  const t = Date.now();
  record("c1", { status: "running", pid: process.pid, startedAt: t - 3000, description: "rename x" });
  record("c2", { status: "starting", startedAt: t - 2000, launchedAt: t - 2000 });
  record("c3", { status: "running", pid: 2 ** 22 + 12345, startedAt: t - 1000 });
  record("c4", { status: "done", startedAt: t, endedAt: t + 500, delivered: true });
  record("c5", { session: "other" });
  record("c6", { source: "mcp", session: undefined });

  const jobs = sessionJobs("s1");
  assert.deepEqual(jobs.map((j) => [j.id, j.status]), [["c1", "running"], ["c2", "running"], ["c3", "lost"], ["c4", "done"]]);
  assert.deepEqual(jobs[0], { id: "c1", subagentType: "grunt", description: "rename x", vendor: "codex", model: "gpt-6.1-terra", effort: "medium", status: "running", startedAt: t - 3000, cwd: dir });
  assert.equal(jobs[1]!.endedAt, undefined);
  assert.equal(typeof jobs[2]!.endedAt, "number", "a lost job carries the time it was found lost");
  assert.equal(jobs[3]!.endedAt, t + 500);
  assert.equal(readJob("c3")?.status, "lost", "the reconcile is written back, as the watcher does");
});
