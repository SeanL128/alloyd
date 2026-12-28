import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UNCONFIRMED, activeJobs, cancelJob, claimDelivery, createJob, historyDir, isAlive, isCancelled, isDelivered, jobsDir, listJobs, processStart, readJob, releaseSlot, reserveSlot, settle, statusJobs, sweepJobs, updateJob, writeJob, type JobRecord } from "./jobs.ts";

const dir = mkdtempSync(join(tmpdir(), "alloyd-jobs-"));
process.env.ALLOYD_HOME = dir;
after(() => rmSync(dir, { recursive: true, force: true }));
function beforeEachReset(): void {
  rmSync(join(dir, "jobs"), { recursive: true, force: true });
  rmSync(join(dir, "slots"), { recursive: true, force: true });
  rmSync(join(dir, "history"), { recursive: true, force: true });
}
beforeEach(beforeEachReset);

const DEAD_PID = 2_000_000_000; // above any real pid: kill(pid, 0) fails with ESRCH

// Watches a child for a short while: true if no signal ended it. isAlive right
// after a TERM can still say true, so a kill is caught by the exit itself.
function untouched(child: ReturnType<typeof spawn>, ms = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(true), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

function record(id: string, patch: Partial<JobRecord> = {}): JobRecord {
  return { id, source: "agent", role: "grunt", vendor: "codex", model: "m", effort: "medium", status: "running", startedAt: Date.now(), cwd: dir, logFile: join(dir, `${id}.log`), ...patch };
}

test("createJob is an exclusive create; updateJob patches via temp+rename", () => {
  createJob(record("a"));
  assert.throws(() => createJob(record("a")), /EEXIST/);
  updateJob("a", { status: "done", files: ["x"] });
  assert.deepEqual([readJob("a")?.status, readJob("a")?.files], ["done", ["x"]]);
  assert.equal(updateJob("nope", { status: "done" }), undefined);
});

test("listJobs reconciles a running record whose process is gone to lost", () => {
  createJob(record("dead", { pid: DEAD_PID }));
  createJob(record("live", { pid: process.pid }));
  createJob(record("young", { status: "starting" }));
  createJob(record("stuck", { status: "starting", startedAt: Date.now() - 60_000 }));
  const byId = Object.fromEntries(listJobs().map((job) => [job.id, job.status]));
  assert.deepEqual(byId, { dead: "lost", live: "running", young: "starting", stuck: "lost" });
  assert.equal(readJob("dead")?.status, "lost", "reconciled status is written back");
  assert.deepEqual(activeJobs().map((job) => job.id).sort(), ["live", "young"]);
});

test("cancelJob marks an active job cancelled and leaves finished ones alone", () => {
  createJob(record("run", { status: "starting" }));
  createJob(record("fin", { status: "done" }));
  assert.equal(cancelJob("run")?.status, "cancelled");
  assert.equal(cancelJob("fin")?.status, "done");
  assert.equal(cancelJob("nope"), undefined);
});

test("sweepJobs takes records older than a day out of jobs/", () => {
  createJob(record("old", { status: "done", startedAt: Date.now() - 25 * 3600_000 }));
  createJob(record("new", { status: "done" }));
  assert.deepEqual(sweepJobs(), ["old"]);
  assert.equal(existsSync(join(jobsDir(), "old.json")), false);
  assert.ok(readJob("new"));
});

test("sweepJobs moves an old record and its spec to history/, out of the live list", () => {
  const startedAt = Date.now() - 25 * 3600_000;
  const specFile = join(jobsDir(), "old.spec.json");
  createJob(record("old", { status: "failed", error: "boom", startedAt, specFile }));
  writeFileSync(specFile, "brief");
  claimDelivery("old");
  utimesSync(join(jobsDir(), "old.delivered"), startedAt / 1000, startedAt / 1000);
  createJob(record("stuck", { status: "running", pid: process.pid, pidStart: UNCONFIRMED, startedAt })); // unconfirmed: never signalled

  assert.deepEqual(sweepJobs().sort(), ["old", "stuck"]);
  assert.deepEqual(listJobs(), []);
  assert.deepEqual(readdirSync(jobsDir()).filter((name) => name.startsWith("old")), []);
  const read = (id: string): JobRecord => JSON.parse(readFileSync(join(historyDir(), `${id}.json`), "utf8"));
  assert.deepEqual([read("old").status, read("old").error], ["failed", "boom"]);
  assert.equal(readFileSync(read("old").specFile!, "utf8"), "brief", "the archived record points at the moved spec");
  assert.equal(read("stuck").status, "cancelled", "a job stopped by the sweep is archived with its final status");
  for (const name of ["old.json", "old.spec.json"]) {
    assert.ok(Math.abs(statSync(join(historyDir(), name)).mtimeMs - startedAt) < 1000, `${name} ages from the job, not the move`);
  }
});

test("sweepJobs keeps logs 7 days, and reports and history 30", () => {
  const put = (sub: string, name: string, days: number): string => {
    mkdirSync(join(dir, sub), { recursive: true });
    const path = join(dir, sub, name);
    writeFileSync(path, "x");
    const t = Date.now() / 1000 - days * 86400;
    utimesSync(path, t, t);
    return path;
  };
  const kept = [put("logs", "a.log", 6), put("reports", "a.md", 29), put("history", "a.json", 29), put("history", "a.spec.json", 29)];
  const gone = [put("logs", "b.log", 8), put("reports", "b.md", 31), put("history", "b.json", 31), put("history", "b.spec.json", 31), put("tmp", "b", 2)];
  sweepJobs();
  assert.deepEqual(kept.filter((path) => !existsSync(path)), []);
  assert.deepEqual(gone.filter((path) => existsSync(path)), []);
});

test("sweepJobs archives a brief its record never got to name", () => {
  const startedAt = Date.now() - 25 * 3600_000;
  createJob(record("early", { status: "failed", startedAt }));
  writeFileSync(join(jobsDir(), "early.spec.json"), "brief");
  utimesSync(join(jobsDir(), "early.spec.json"), startedAt / 1000, startedAt / 1000);
  assert.deepEqual(sweepJobs(), ["early"]);
  const moved = join(historyDir(), "early.spec.json");
  assert.equal(readFileSync(moved, "utf8"), "brief");
  assert.equal(JSON.parse(readFileSync(join(historyDir(), "early.json"), "utf8")).specFile, moved);
});

test("sweepJobs leaves a brief whose record another sweep has just moved", () => {
  mkdirSync(jobsDir(), { recursive: true });
  const specFile = join(jobsDir(), "mid.spec.json"); // the other sweep: record gone, brief not moved yet
  writeFileSync(specFile, "brief");
  const t = Date.now() / 1000 - 2 * 86400;
  utimesSync(specFile, t, t);
  sweepJobs();
  assert.equal(readFileSync(specFile, "utf8"), "brief");
});

test("sweepJobs stops a job still running after a day, then archives it", async () => {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const stopped = untouched(child, 3000);
  createJob(record("stuck", { pid: child.pid, pidStart: processStart(child.pid!), startedAt: Date.now() - 25 * 3600_000 }));
  try {
    assert.deepEqual(sweepJobs(), ["stuck"]);
    assert.equal(await stopped, false, "the process group got the signal");
  } finally {
    child.kill("SIGKILL");
  }
});

test("sweepJobs leaves a job that can't be archived whole: record, brief and worktree", () => {
  const repo = join(dir, "blocked-repo");
  const path = join(dir, "blocked-worktree");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "c");
  assert.equal(git("worktree", "add", "-q", "-b", "alloyd/blocked", path, "HEAD").status, 0);
  const startedAt = Date.now() - 25 * 3600_000;
  const specFile = join(jobsDir(), "old.spec.json");
  createJob(record("old", { status: "done", startedAt, specFile, worktree: { path, branch: "alloyd/blocked", repo } }));
  writeFileSync(specFile, "brief");
  utimesSync(specFile, startedAt / 1000, startedAt / 1000);
  writeFileSync(historyDir(), "a file where the folder should be");
  assert.deepEqual(sweepJobs(), []);
  assert.equal(readJob("old")?.specFile, specFile);
  assert.equal(readFileSync(specFile, "utf8"), "brief");
  assert.equal(existsSync(path), true);
});

test("reserveSlot caps concurrent jobs and releaseSlot frees a slot", () => {
  const now = Date.now();
  const ids = [0, 1, 2].map((n) => `${now.toString(36)}-s${n}`);
  for (const id of ids.slice(0, 2)) createJob(record(id, { pid: process.pid }));
  assert.equal(reserveSlot(ids[0]!, 2), 0);
  assert.equal(reserveSlot(ids[1]!, 2), 1);
  assert.equal(reserveSlot(ids[2]!, 2), undefined, "a fresh holder without a record is a launch in progress");
  releaseSlot(ids[0]!);
  assert.equal(reserveSlot(ids[2]!, 2), 0);
});

test("reserveSlot reclaims a slot held by a lost job or by a stale holder with no record", () => {
  createJob(record("gone", { pid: DEAD_PID }));
  mkdirSync(join(dir, "slots"), { recursive: true });
  writeFileSync(join(dir, "slots", "0"), "gone");
  writeFileSync(join(dir, "slots", "1"), "stale-holder");
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "slots", "1"), old, old); // no record, past the grace: a launch that died
  const fresh = (n: number): string => `${Date.now().toString(36)}-n${n}`; // real ids lead with their creation time
  assert.equal(reserveSlot(fresh(1), 2), 0);
  assert.equal(reserveSlot(fresh(2), 2), 1);
  assert.equal(reserveSlot(fresh(3), 2), undefined);
});

test("listJobs ignores <id>.spec.json files next to the records", () => {
  createJob(record("withspec", { status: "done" }));
  writeFileSync(join(jobsDir(), "withspec.spec.json"), JSON.stringify({ call: {} }));
  assert.deepEqual(listJobs().map((job) => job.id), ["withspec"]);
  assert.deepEqual(sweepJobs(Date.now() + 25 * 3600_000), ["withspec"]);
});

test("cancelJob kills the vendor's own process group as well as the runner's", async () => {
  const runner = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const vendor = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const exited = (child: typeof runner): Promise<void> => new Promise((resolve) => child.once("exit", () => resolve()));
  try {
    createJob(record("kill", { pid: runner.pid, vendorPid: vendor.pid }));
    assert.equal(cancelJob("kill")?.status, "cancelled");
    await Promise.all([exited(runner), exited(vendor)]);
  } finally {
    runner.kill("SIGKILL");
    vendor.kill("SIGKILL");
  }
});

test("an empty slot file blocks only for the grace period", () => {
  mkdirSync(join(dir, "slots"), { recursive: true });
  writeFileSync(join(dir, "slots", "0"), ""); // died between exclusive create and write
  assert.equal(reserveSlot("a-1", 1), undefined, "a fresh empty slot may be a launch mid-write");
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "slots", "0"), old, old);
  assert.equal(reserveSlot("a-1", 1), 0);
});

test("a slot file that can't be read stays busy, and a stale one doesn't count toward the limit", () => {
  mkdirSync(join(dir, "slots", "0"), { recursive: true }); // a folder: reading it fails, but not with ENOENT
  assert.equal(reserveSlot("a-1", 1), undefined);
  writeFileSync(join(dir, "slots", "1"), "stale-holder");
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "slots", "1"), old, old);
  assert.equal(reserveSlot("a-1", 3, 1), undefined, "slot 0 uses up the limit");
  writeFileSync(join(dir, "slots", "7"), "launching"); // past the cap: it was lowered while this ran
  assert.equal(reserveSlot("a-1", 3, 2), undefined, "slots 0 and 7 use up the limit");
  assert.equal(reserveSlot("a-1", 3, 3), 1);
});

test("releaseSlot frees a slot past the current cap", () => {
  mkdirSync(join(dir, "slots"), { recursive: true });
  writeFileSync(join(dir, "slots", "4"), "capped");
  releaseSlot("capped");
  assert.equal(existsSync(join(dir, "slots", "4")), false);
});

test("settle never writes lost over an outcome the process wrote before it exited", () => {
  createJob(record("raced", { pid: DEAD_PID }));
  const staleRead = readJob("raced")!; // running, read before the runner finished
  updateJob("raced", { status: "done", files: ["a"] }); // the runner's last write, then it exits
  assert.equal(settle(staleRead, Date.now()).status, "done");
  assert.equal(readJob("raced")?.status, "done");
});

test("a starting job's grace runs from launchedAt once the launcher hands off", () => {
  const long = Date.now() - 120_000; // a slow snapshot or worktree add
  createJob(record("slow", { status: "starting", startedAt: long, launchedAt: Date.now(), pid: DEAD_PID }));
  assert.equal(readJob("slow") && listJobs()[0]?.status, "starting");
});

test("a pid whose start time no longer matches counts as gone, and cancel leaves it alone", async () => {
  assert.equal(isAlive(process.pid, processStart(process.pid)), true);
  assert.equal(isAlive(process.pid, "Thu Jan  1 00:00:00 1970"), false);
  const stranger = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  try {
    createJob(record("reused", { pid: stranger.pid, pidStart: "Thu Jan  1 00:00:00 1970" }));
    assert.equal(listJobs()[0]?.status, "lost");
    createJob(record("reused2", { status: "starting", pid: stranger.pid, pidStart: "Thu Jan  1 00:00:00 1970" }));
    cancelJob("reused2");
    assert.equal(isAlive(stranger.pid), true, "a recycled pid's process is not signalled");
  } finally {
    stranger.kill("SIGKILL");
  }
});

test("sweepJobs removes old artefacts, keeps a young job's, and removes only clean worktrees", () => {
  const day = 31 * 24 * 3600_000; // past every folder's limit
  const aged = (path: string): void => {
    const t = new Date(Date.now() - day);
    utimesSync(path, t, t);
  };
  for (const sub of ["logs", "reports", "tmp"]) mkdirSync(join(dir, sub), { recursive: true });
  createJob(record("young", { status: "done" }));
  writeFileSync(join(dir, "logs", "young.log"), "x");
  aged(join(dir, "logs", "young.log")); // old file, young record: kept
  writeFileSync(join(dir, "logs", "orphan.log"), "x");
  aged(join(dir, "logs", "orphan.log"));
  writeFileSync(join(dir, "reports", "orphan.md"), "x");
  aged(join(dir, "reports", "orphan.md"));
  writeFileSync(join(jobsDir(), "orphan.spec.json"), "{}");
  aged(join(jobsDir(), "orphan.spec.json"));
  writeFileSync(join(dir, "reports", "fresh.md"), "x"); // young file, no record: kept

  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  git(repo, "init", "-q");
  writeFileSync(join(repo, "f"), "1");
  writeFileSync(join(repo, ".gitignore"), ".env.local\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "c");
  git(repo, "config", "status.showUntrackedFiles", "no"); // must not hide a new file from the check
  for (const id of ["clean", "dirty", "ignored", "untracked"]) {
    const path = join(dir, "worktrees", id);
    git(repo, "worktree", "add", "-q", "-b", `alloyd/${id}`, path, "HEAD");
    createJob(record(id, { status: "done", startedAt: Date.now() - day, worktree: { path, branch: `alloyd/${id}`, repo } }));
  }
  writeFileSync(join(dir, "worktrees", "dirty", "f"), "codex edit");
  writeFileSync(join(dir, "worktrees", "ignored", ".env.local"), "secret");
  writeFileSync(join(dir, "worktrees", "untracked", "new.txt"), "new");

  assert.deepEqual(sweepJobs().sort(), ["clean"]);
  assert.ok(readJob("dirty"), "a worktree holding edits keeps its record, so status still points at it");
  assert.equal(existsSync(join(dir, "worktrees", "clean")), false);
  assert.ok(readJob("ignored"));
  assert.equal(existsSync(join(dir, "worktrees", "ignored", ".env.local")), true, "git calls this clean; the ignored file is still work");
  assert.equal(existsSync(join(dir, "worktrees", "untracked", "new.txt")), true);
  assert.equal(git(repo, "branch", "--list", "alloyd/clean").stdout.trim(), "");
  assert.equal(existsSync(join(dir, "worktrees", "dirty", "f")), true, "a worktree holding edits is kept");
  assert.equal(existsSync(join(dir, "logs", "young.log")), true);
  assert.equal(existsSync(join(dir, "reports", "fresh.md")), true);
  for (const gone of [join(dir, "logs", "orphan.log"), join(dir, "reports", "orphan.md"), join(jobsDir(), "orphan.spec.json")]) {
    assert.equal(existsSync(gone), false, gone);
  }
});

test("a cancel with no record yet leaves a marker that stops the launch", () => {
  assert.equal(cancelJob("nothing-yet"), undefined);
  assert.equal(isCancelled("nothing-yet"), true);
});

test("a stale writer that lands after a cancel leaves the job cancelled", () => {
  createJob(record("over", { status: "starting" }));
  const stale = readJob("over")!;
  cancelJob("over");
  writeJob({ ...stale, status: "running", vendorPidStart: "x" }); // a runner that read before the cancel
  assert.deepEqual([readJob("over")?.status, readJob("over")?.vendorPidStart], ["cancelled", "x"]);
  assert.equal(isCancelled("over"), true);
});

test("with a cancel marker, any write ends cancelled and keeps its other fields", () => {
  createJob(record("late", { status: "running" }));
  writeFileSync(join(jobsDir(), "late.cancel"), ""); // the cancel's record write has not landed yet
  updateJob("late", { status: "done", endedAt: 5, files: ["a.ts"], verify: { command: "t", exitCode: 0 } });
  const after = readJob("late")!;
  assert.deepEqual([after.status, after.endedAt, after.error, after.files, after.verify?.exitCode], ["cancelled", 5, "cancelled", ["a.ts"], 0]);
  updateJob("late", { status: "running" }); // a blind status write (the MCP onSpawn shape)
  assert.equal(readJob("late")?.status, "cancelled");
});

test("settle saves and returns cancelled, not lost, for a dead job with a cancel marker", () => {
  createJob(record("gone", { pid: DEAD_PID }));
  writeFileSync(join(jobsDir(), "gone.cancel"), ""); // the cancel's record write has not landed yet
  assert.equal(settle(readJob("gone")!, Date.now()).status, "cancelled");
  assert.equal(readJob("gone")?.status, "cancelled");
});

test("cancelJob kills the pids of a record a writer already flipped to cancelled", async () => {
  const runner = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const exited = new Promise<string | null>((resolve) => runner.once("exit", (_code, signal) => resolve(signal)));
  try {
    createJob(record("flip", { pid: runner.pid }));
    writeFileSync(join(jobsDir(), "flip.cancel"), "");
    updateJob("flip", { vendorPidStart: "x" }); // the runner's write sees the marker and flips it
    assert.equal(readJob("flip")?.status, "cancelled");
    assert.equal(cancelJob("flip")?.status, "cancelled");
    assert.equal(await exited, "SIGTERM"); // killed by the cancel, not by the finally
  } finally {
    runner.kill("SIGKILL");
  }
});

test("a cancel that loses to completion leaves the record finished, and a delivery claim keeps it so", () => {
  createJob(record("won", { status: "done", files: ["a.ts"] }));
  writeFileSync(join(jobsDir(), "won.cancel"), ""); // the losing cancel's marker
  assert.equal(cancelJob("won")?.status, "done");
  assert.equal(claimDelivery("won"), true);
  assert.deepEqual([readJob("won")?.status, readJob("won")?.files], ["done", ["a.ts"]]);
});

test("cancelJob refuses an id with path parts", () => {
  assert.equal(cancelJob("../escape"), undefined);
  assert.equal(existsSync(join(dir, "escape.cancel")), false);
});

test("a finished job is not cancelled and gets no marker", () => {
  createJob(record("fin2", { status: "done" }));
  assert.equal(cancelJob("fin2")?.status, "done");
  assert.equal(isCancelled("fin2"), false);
});

test("delivery is the marker, whatever the record's field says", () => {
  createJob(record("dl", { status: "done" }));
  assert.equal(claimDelivery("dl"), true);
  updateJob("dl", { delivered: undefined }); // a concurrent write dropped the field
  assert.equal(isDelivered("dl"), true);
  assert.equal(claimDelivery("dl"), false);
});

test("concurrent reclaims of one slot grant it once (slot lock)", async () => {
  // A holder that reconcile calls gone, so every racer tries to reclaim it.
  createJob(record("gone2", { pid: DEAD_PID }));
  mkdirSync(join(dir, "slots"), { recursive: true });
  writeFileSync(join(dir, "slots", "0"), "gone2");
  const script = `
    process.env.ALLOYD_HOME = ${JSON.stringify(dir)};
    const { reserveSlot } = await import(${JSON.stringify(new URL("./jobs.ts", import.meta.url).href)});
    console.log(String(reserveSlot("r-" + process.pid, 1)));`;
  const racers = Array.from({ length: 6 }, () =>
    new Promise<string>((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("exit", () => resolve(out.trim()));
    }));
  const results = await Promise.all(racers);
  assert.equal(results.filter((r) => r === "0").length, 1, results.join(","));
});

test("a slow lock holder is waited for, and a killed one blocks nobody", async (t) => {
  const lock = join(dir, "slots.lock");
  const script = `
    const db = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(${JSON.stringify(lock)});
    db.exec("BEGIN EXCLUSIVE");
    console.log("held");
    setTimeout(() => db.close(), Number(process.argv[1]));`;
  const hold = async (ms: number) => {
    const child = spawn(process.execPath, ["-e", script, String(ms)], { stdio: ["ignore", "pipe", "ignore"] });
    t.after(() => child.kill("SIGKILL"));
    await new Promise((resolve) => child.stdout.once("data", resolve));
    return child;
  };
  await hold(2000);
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(lock, old, old); // age must not matter
  const start = Date.now();
  assert.equal(reserveSlot("after-slow", 2), 0);
  assert.ok(Date.now() - start >= 400, "waited for the holder");

  const killed = await hold(60_000);
  const gone = new Promise((resolve) => killed.once("exit", resolve));
  killed.kill("SIGKILL");
  await gone;
  assert.equal(reserveSlot("after-killed", 2), 1);

  // A release that can't get the lock must not throw: its caller still has the
  // job's end to record. The slot is reclaimed after that.
  createJob(record("after-killed", { pid: process.pid }));
  const stuck = await hold(60_000);
  const releasing = Date.now();
  releaseSlot("after-killed");
  assert.ok(Date.now() - releasing < 6000, "gave up well before the 10 s a launch waits");
  assert.equal(existsSync(join(dir, "slots", "1")), true, "the lock was held, so the slot stays");
  updateJob("after-killed", { status: "done", endedAt: Date.now() });
  const stopped = new Promise((resolve) => stuck.once("exit", resolve));
  stuck.kill("SIGKILL");
  await stopped;
  assert.equal(reserveSlot("reclaims", 2), 1);
});

test("racing launches can't pass a limit below the cap", async () => {
  mkdirSync(join(dir, "slots"), { recursive: true });
  writeFileSync(join(dir, "slots", "2"), "busy"); // one job already holds the last slot
  const script = `
    process.env.ALLOYD_HOME = ${JSON.stringify(dir)};
    const { reserveSlot } = await import(${JSON.stringify(new URL("./jobs.ts", import.meta.url).href)});
    console.log(String(reserveSlot("r-" + process.pid, 3, 2)));`;
  const racers = Array.from({ length: 6 }, () =>
    new Promise<string>((resolve) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("exit", () => resolve(out.trim()));
    }));
  const results = await Promise.all(racers);
  assert.deepEqual(results.sort(), ["0", ...Array(5).fill("undefined")]);
});

test("settle stops a live vendor whose runner is gone, and says so", async () => {
  const vendor = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const exited = new Promise<string | null>((resolve) => vendor.once("exit", (_code, signal) => resolve(signal)));
  try {
    createJob(record("orphan", { pid: DEAD_PID, vendorPid: vendor.pid, vendorPidStart: processStart(vendor.pid!) }));
    const settled = listJobs()[0];
    assert.equal(settled?.status, "lost");
    assert.match(String(settled?.error), /sent its vendor SIGTERM/);
    assert.equal(await exited, "SIGTERM");
  } finally {
    vendor.kill("SIGKILL");
  }
});

test("a lost runner leaves a vendor whose start time no longer matches, or was never confirmed, alone", async () => {
  for (const vendorPidStart of ["Thu Jan  1 00:00:00 1970", UNCONFIRMED]) {
    beforeEachReset();
    const stranger = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      const watch = untouched(stranger);
      createJob(record("orphan2", { pid: DEAD_PID, vendorPid: stranger.pid, vendorPidStart }));
      assert.equal(listJobs()[0]?.status, "lost");
      assert.match(String(readJob("orphan2")?.error), /without writing an outcome/);
      assert.equal(cancelJob("orphan2")?.status, "lost");
      assert.equal(await watch, true, `${vendorPidStart}: not signalled`);
    } finally {
      stranger.kill("SIGKILL");
    }
  }
});

test("when ps can't give a start time, the job stays running and nothing is signalled", async () => {
  const live = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const path = process.env.PATH;
  try {
    const watch = untouched(live);
    const bin = join(dir, "fakebin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const start = processStart(live.pid!);
    assert.ok(start, "the real ps confirms the pid first");
    process.env.PATH = `${bin}:${path}`;
    assert.equal(isAlive(live.pid, start), true, "unknown counts as alive for status");
    createJob(record("blind", { pid: live.pid, pidStart: start }));
    assert.equal(listJobs()[0]?.status, "running");
    assert.equal(cancelJob("blind")?.status, "cancelled");
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    assert.equal(await watch, true, "an unconfirmed pid is not signalled");
  } finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    live.kill("SIGKILL");
  }
});

test("cancel on a lost record stops its live vendor and leaves it lost, with no marker", async () => {
  const vendor = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  const exited = new Promise<string | null>((resolve) => vendor.once("exit", (_code, signal) => resolve(signal)));
  try {
    createJob(record("lost1", { status: "lost", pid: DEAD_PID, vendorPid: vendor.pid, vendorPidStart: processStart(vendor.pid!) }));
    assert.equal(cancelJob("lost1")?.status, "lost");
    assert.equal(await exited, "SIGTERM");
    assert.equal(readJob("lost1")?.status, "lost");
    assert.equal(isCancelled("lost1"), false);
  } finally {
    vendor.kill("SIGKILL");
  }
});

test("statusJobs keeps every job that needs attention plus the newest finished, and counts the rest", () => {
  const kept = join(dir, "kept-tree");
  mkdirSync(kept, { recursive: true });
  // Oldest first, so none of the first four is listed for being recent.
  createJob(record("active", { pid: process.pid, startedAt: 1 }));
  createJob(record("unread", { status: "done", startedAt: 2, endedAt: 2 }));
  createJob(record("tree", { status: "done", startedAt: 3, endedAt: 3, delivered: true, worktree: { path: kept, branch: "b" } }));
  createJob(record("treegone", { status: "done", startedAt: 4, endedAt: 4, delivered: true, worktree: { path: join(dir, "gone"), branch: "b" } }));
  createJob(record("oldmcp", { source: "mcp", status: "done", startedAt: 5, endedAt: 5 }));
  createJob(record("slow", { status: "done", startedAt: 6, endedAt: 100 }));
  for (let i = 0; i < 5; i++) createJob(record(`f${i}`, { status: "failed", startedAt: 10 + i, endedAt: 10 + i }));
  for (const id of ["slow", "f0", "f1", "f2", "f3", "f4"]) claimDelivery(id);

  const { listed, omitted } = statusJobs(listJobs());
  assert.deepEqual(listed.map((job) => job.id), ["active", "unread", "tree", "slow", "f1", "f2", "f3", "f4"], "slow started early but finished last");
  assert.equal(omitted, 3); // treegone, oldmcp, f0
  assert.deepEqual(statusJobs([]), { listed: [], omitted: 0 });
});
