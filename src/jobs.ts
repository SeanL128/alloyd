import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Vendor } from "./usage.ts";

// One JSON file per dispatch job, shared by every process that touches it: the
// detached dispatch-cli child (writes status), the MCP server (cancel, sweep,
// status) and the hooks module (delivery). Writes go temp + rename so a reader
// never sees half a record.

export type JobStatus = "starting" | "running" | "done" | "failed" | "cancelled" | "lost";
export type JobRecord = {
  id: string;
  session?: string;
  source: "mcp" | "agent";
  role: string;
  vendor: Vendor;
  model: string;
  effort: string;
  status: JobStatus;
  startedAt: number; // epoch ms
  launchedAt?: number; // agent jobs: when the launcher handed off to the runner (the grace runs from here)
  endedAt?: number;
  pid?: number; // process-group leader; kill(-pid) stops the whole tree
  pidStart?: string; // the pid's start time (ps lstart): a recycled pid won't match
  vendorPid?: number; // agent jobs: the vendor runs in its own group under the runner
  vendorPidStart?: string;
  cwd: string;
  logFile: string; // full vendor output
  reportFile?: string; // plain-text report written by alloyd (agent jobs)
  subagentType?: string;
  description?: string;
  specFile?: string;
  files?: string[];
  diffStat?: string;
  verify?: { command: string; exitCode: number | null; skipped?: string };
  check?: { header: string; details: string }; // explicit brief dispatches: alloyd's own verify run and diff
  fallbackOk?: boolean;
  worktree?: { path: string; branch: string; repo?: string };
  error?: string;
  noFallback?: string; // alloyd's own words: why a failed job with no attributed edits was not re-run on Claude
  delivered?: boolean;
};

export const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_DAYS = 7; // raw logs are nearly all of the disk use
const HISTORY_DAYS = 30; // archived records and specs, and reports

export function alloydHome(): string {
  return process.env.ALLOYD_HOME ?? join(homedir(), ".claude", "alloyd");
}

export function jobsDir(): string {
  return join(alloydHome(), "jobs");
}

// Finished jobs older than a day. Nothing live reads it, so a resumed session
// can't deliver or re-run an old job.
export function historyDir(): string {
  return join(alloydHome(), "history");
}

function recordPath(id: string): string {
  return join(jobsDir(), `${id}.json`);
}

export function newJobId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// A cancel wins every write. A marker already there is written as cancelled in
// one rename, so no reader sees the stale status. The marker is checked again
// AFTER the write: if a cancel's "cancelled" landed between our read and our
// rename, its marker is there by then, so the record is put back. Whatever the
// order, the last write to land ends cancelled. Other fields (files, verify)
// are kept. Returns what was written.
export function writeJob(record: JobRecord): JobRecord {
  mkdirSync(jobsDir(), { recursive: true });
  const tmp = `${recordPath(record.id)}.${process.pid}.tmp`;
  const put = (r: JobRecord): JobRecord => {
    writeFileSync(tmp, JSON.stringify(r, null, 2));
    renameSync(tmp, recordPath(r.id));
    return r;
  };
  const asCancelled = (r: JobRecord): JobRecord =>
    r.status === "cancelled" ? r : { ...r, status: "cancelled", endedAt: r.endedAt ?? Date.now(), error: r.error ?? "cancelled" };
  const written = put(isCancelled(record.id) ? asCancelled(record) : record);
  return written.status !== "cancelled" && isCancelled(record.id) ? put(asCancelled(record)) : written;
}

// Exclusive create: two launches racing for the last cap slot can't both win,
// because each reserves its own file before counting.
export function createJob(record: JobRecord): void {
  mkdirSync(jobsDir(), { recursive: true });
  const fd = openSync(recordPath(record.id), "wx");
  try {
    writeFileSync(fd, JSON.stringify(record, null, 2));
  } finally {
    closeSync(fd);
  }
}

export function readJob(id: string): JobRecord | undefined {
  try {
    return JSON.parse(readFileSync(recordPath(id), "utf8")) as JobRecord;
  } catch {
    return undefined;
  }
}

export function updateJob(id: string, patch: Partial<JobRecord>): JobRecord | undefined {
  const record = readJob(id);
  if (!record) return undefined;
  return writeJob({ ...record, ...patch });
}

// Exclusive create of <id>.delivered: exactly one caller wins, whichever
// process it is in. The marker is the truth (isDelivered). The claim does not
// write the record: a stale copy could drop fields, and a cancel marker left on
// a job that finished first would flip it to cancelled.
export function isDelivered(id: string): boolean {
  return existsSync(join(jobsDir(), `${id}.delivered`));
}

// A cancel leaves <id>.cancel before it touches the record, and every writer
// that could start work checks for it AFTER its own write. writeJob does the
// same for the record, so a stale writer can't leave a cancelled job running.
export function isCancelled(id: string): boolean {
  return existsSync(join(jobsDir(), `${id}.cancel`));
}

export function claimDelivery(id: string): boolean {
  mkdirSync(jobsDir(), { recursive: true });
  try {
    closeSync(openSync(join(jobsDir(), `${id}.delivered`), "wx"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  return true;
}

// A child pid written before its start time: no record-based kill trusts it.
export const UNCONFIRMED = "unconfirmed";

// The start time ps reports for a pid, or undefined when there is no such
// process. Stored next to each pid so a recycled pid is never taken for the job.
export function processStart(pid: number): string | undefined {
  // Fixed locale and zone: the writer and the checker may run in different
  // environments. Bounded: a hung ps would block the event loop, and with it a
  // verify run's time limit. A ps that is cut off answers "unknown".
  // SIGKILL, because a ps that ignores TERM would run past the limit; a cut-off
  // run sets ps.error even when it printed and exited 0.
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, killSignal: "SIGKILL", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  const out = ps.status === 0 && !ps.error ? (ps.stdout ?? "").trim() : "";
  return out || undefined;
}

// The start time to store beside a new pid. A failed lookup stores UNCONFIRMED,
// never nothing: a missing start time is trusted as a pre-0.2 record.
export function recordStart(pid: number): string {
  return processStart(pid) ?? UNCONFIRMED;
}

// "unknown": kill(pid, 0) found the pid but ps gave no start time to check it
// against (ps failed, or the pid died in between). ps exits 1 for both, so the
// two can't be told apart.
type Liveness = "alive" | "dead" | "unknown";
function liveness(pid: number | undefined, start?: string): Liveness {
  if (!pid) return "dead";
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return "dead";
  }
  // Records written before start times were stored have none: trust the pid.
  // A pid written as UNCONFIRMED is new and not yet checked: never trust it.
  if (start === undefined) return "alive";
  if (start === UNCONFIRMED) return "unknown";
  const now = processStart(pid);
  if (now === undefined) return "unknown";
  return now === start ? "alive" : "dead";
}

// For status: an unknown pid counts as alive, so a ps hiccup never marks a
// running job lost. A later read settles it.
export function isAlive(pid: number | undefined, start?: string): boolean {
  return liveness(pid, start) !== "dead";
}

// For signals: only a confirmed pid is killed, so a recycled pid is never
// signalled, even when ps can't answer. Returns whether a signal was sent.
function stopGroup(pid: number | undefined, start?: string): boolean {
  if (liveness(pid, start) !== "alive") return false;
  try {
    process.kill(-pid!, "SIGTERM");
    return true;
  } catch {
    return false; // already gone
  }
}

const ACTIVE: JobStatus[] = ["starting", "running"];
const FINISHED: JobStatus[] = ["done", "failed", "lost"]; // terminal, and not by a cancel
const STARTING_GRACE_MS = 30_000;

// A running record whose process is gone was killed or crashed before it could
// write its outcome: report it as lost rather than letting it hold a cap slot.
function reconcile(record: JobRecord, now: number): JobRecord {
  if (record.status === "running" && !isAlive(record.pid, record.pidStart)) {
    return { ...record, status: "lost", endedAt: now, error: record.error ?? "process exited without writing an outcome" };
  }
  if (record.status === "starting" && now - (record.launchedAt ?? record.startedAt) > STARTING_GRACE_MS && !isAlive(record.pid, record.pidStart)) {
    return { ...record, status: "lost", endedAt: now, error: record.error ?? "never started" };
  }
  return record;
}

// Writes "lost" only if the record still holds the status the dead process
// left. The re-read comes after the liveness check: a dead process writes no
// more, so a "done" it wrote before exiting is seen here and kept.
export function settle(record: JobRecord, now: number): JobRecord {
  if (reconcile(record, now) === record) return record;
  // Judge the fresh copy, not the stale one: it may carry a launchedAt or a
  // new pid written since.
  const fresh = readJob(record.id);
  if (!fresh) return record;
  const fixed = reconcile(fresh, now);
  if (fixed === fresh) return fixed;
  // A dead runner leaves its vendor running with no time limit and nobody to
  // collect its output: stop it, so it stops burning the meter.
  const stopped = stopGroup(fresh.vendorPid, fresh.vendorPidStart);
  // What was written, not "lost": a marked record is saved as cancelled.
  return writeJob(stopped ? { ...fixed, error: fresh.error ?? "the runner exited; alloyd sent its vendor SIGTERM" } : fixed);
}

export function listJobs(now = Date.now()): JobRecord[] {
  let names: string[];
  try {
    names = readdirSync(jobsDir()).filter((name) => name.endsWith(".json") && !name.endsWith(".spec.json"));
  } catch {
    return [];
  }
  const records: JobRecord[] = [];
  for (const name of names) {
    const record = readJob(name.slice(0, -5));
    if (!record) continue;
    records.push(settle(record, now));
  }
  return records.sort((a, b) => a.startedAt - b.startedAt);
}

export function activeJobs(filter: (record: JobRecord) => boolean = () => true, now = Date.now()): JobRecord[] {
  return listJobs(now).filter((record) => ACTIVE.includes(record.status) && filter(record));
}

// What status lists: every job that still needs attention (active, an agent
// notice not delivered, a worktree still on disk) plus the newest finished ones.
// Explicit dispatches have no delivery marker, so they count as finished.
export function statusJobs(jobs: JobRecord[], recent = 5): { listed: JobRecord[]; omitted: number } {
  const open = (job: JobRecord): boolean =>
    ACTIVE.includes(job.status)
    || (job.source === "agent" && !job.delivered && !isDelivered(job.id))
    || (job.worktree !== undefined && existsSync(job.worktree.path));
  const newest = jobs.filter((job) => !open(job))
    .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
    .slice(0, recent);
  const listed = jobs.filter((job) => newest.includes(job) || open(job));
  return { listed, omitted: jobs.length - listed.length };
}

function stopAll(record: JobRecord): void {
  stopGroup(record.vendorPid, record.vendorPidStart);
  stopGroup(record.pid, record.pidStart);
}

// The marker comes first, then the record is read: a pid written before the
// marker is killed here, and a writer after it sees the marker and stops. With
// no record yet (a launcher still working), the marker alone stops the launch.
// A record already "cancelled" still has its pids killed: a writer that saw
// the marker may have flipped it before this read, with its processes alive.
// A job that finished first keeps the marker but stays as it is: nothing writes
// a finished record again (claimDelivery writes only its own marker).
export function cancelJob(id: string): JobRecord | undefined {
  if (!/^[\w-]+$/.test(id)) return undefined; // the id names a file: no path parts
  // A lost job is finished, but its vendor may outlive the runner (a record
  // lost before 0.3.3, or one whose vendor ps couldn't confirm): stop what is
  // still confirmed alive, and leave the record lost with no marker.
  const finished = (r: JobRecord): JobRecord => {
    if (r.status === "lost") stopAll(r);
    return r;
  };
  const before = readJob(id);
  if (before && FINISHED.includes(before.status)) return finished(before);
  mkdirSync(jobsDir(), { recursive: true });
  writeFileSync(join(jobsDir(), `${id}.cancel`), "");
  const record = readJob(id);
  if (!record) return undefined;
  if (FINISHED.includes(record.status)) return finished(record);
  stopAll(record);
  if (record.status === "cancelled") return record;
  return updateJob(id, { status: "cancelled", endedAt: Date.now(), error: record.error ?? "cancelled" });
}

// No --force and `branch -d`, not -D: git keeps a worktree that holds edits and
// a branch with unmerged commits, so cleanup never throws work away. Git calls
// a worktree clean when it holds only ignored files (.env.local), so those are
// checked for here. If git can't say, the worktree stays. `unused` skips that
// check: before a launch, ignored files can only come from a checkout hook.
// True when the worktree is gone (removed now, or already).
export function removeWorktree(worktree: NonNullable<JobRecord["worktree"]>, unused = false): boolean {
  if (!existsSync(worktree.path)) return true;
  const repo = worktree.repo ?? worktree.path; // older records: git finds the main repo from inside
  if (!unused) {
    const status = spawnSync("git", ["-C", worktree.path, "status", "--porcelain", "--ignored", "--untracked-files=normal"], { encoding: "utf8" });
    if (status.status !== 0 || status.stdout.trim() !== "") return false;
  }
  if (spawnSync("git", ["-C", repo, "worktree", "remove", worktree.path]).status !== 0) return false;
  spawnSync("git", ["-C", repo, "branch", "-d", worktree.branch]);
  return true;
}

// The rename is the claim: with several servers sweeping, one wins, and what it
// moves is the latest record, never a stale copy. It throws when the record is
// gone or can't move, and then nothing has changed.
function archiveJob(id: string): void {
  const path = join(historyDir(), `${id}.json`);
  const specFile = join(historyDir(), `${id}.spec.json`);
  renameSync(recordPath(id), path);
  try {
    // By name, not record.specFile: a launcher that died early never set it.
    if (existsSync(join(jobsDir(), `${id}.spec.json`))) renameSync(join(jobsDir(), `${id}.spec.json`), specFile);
    const record = JSON.parse(readFileSync(path, "utf8")) as JobRecord;
    if (existsSync(specFile)) {
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...record, specFile }, null, 2));
      renameSync(tmp, path);
    }
    // Both age from the job's start, so they expire together.
    for (const file of [path, specFile]) if (existsSync(file)) utimesSync(file, record.startedAt / 1000, record.startedAt / 1000);
  } catch {
    // Archived already; only the spec's path or the dates may be off.
  }
}

// Records older than a day move to history/ with their spec; one still running
// that long is killed first (a 30-minute dispatch cap means it is stuck). Its
// worktree goes if it is clean. Then each folder drops files past its own age,
// unless a record still in jobs/ owns them (file names start with the job id).
// Returns the archived ids.
export function sweepJobs(now = Date.now()): string[] {
  const archived: string[] = [];
  const kept = new Set<string>();
  for (const record of listJobs(now)) {
    if (now - record.startedAt < DAY_MS) {
      kept.add(record.id);
      continue;
    }
    try {
      mkdirSync(historyDir(), { recursive: true }); // before the worktree goes: a job that can't be archived keeps it
      if (ACTIVE.includes(record.status)) cancelJob(record.id);
      // A worktree that holds work keeps its record, so status still points at it.
      if (record.worktree && !removeWorktree(record.worktree)) {
        kept.add(record.id);
        continue;
      }
      archiveJob(record.id);
      archived.push(record.id);
    } catch {
      kept.add(record.id); // a full disk, or another server took it: leave its files
    }
  }
  for (const [name, days] of Object.entries({ jobs: 1, tmp: 1, logs: LOG_DAYS, reports: HISTORY_DAYS, history: HISTORY_DAYS })) {
    const dir = join(alloydHome(), name);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of names) {
      if (kept.has(file.split(".")[0] ?? "")) continue;
      const path = join(dir, file);
      try {
        // A brief left in jobs/ may be one another sweep is about to move.
        const limit = file.endsWith(".spec.json") ? HISTORY_DAYS : days;
        if (now - statSync(path).mtimeMs > limit * DAY_MS) rmSync(path, { force: true });
      } catch {
        // Gone already, or a folder: leave it.
      }
    }
  }
  return archived;
}

// Codex cap (maxCodexJobs): slot files slots/0..cap-1, each taken by exclusive
// create and holding the job id. A slot whose job is no longer active is
// reclaimed, so a crashed job can't hold one for a day.
function slotPath(n: number): string {
  return join(alloydHome(), "slots", String(n));
}

// Reserve and release run under one lock, so a reclaim's read-then-rm can't
// interleave with another launch's create or a release. It is SQLite's lock on
// a database with no data: the OS drops it when its holder dies, and nobody can
// break one whose holder is only slow (a lock with an expiry allowed that). The
// file sits outside slots/: reading it there would drop the reader's own lock.
// Throws once `waitMs` passes without the lock.
function withSlotLock<T>(fn: () => T, waitMs = 10_000): T {
  mkdirSync(join(alloydHome(), "slots"), { recursive: true });
  // Loaded here, so commands that take no slot don't print Node's SQLite warning.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  let lock: InstanceType<typeof DatabaseSync> | undefined;
  try {
    lock = new DatabaseSync(join(alloydHome(), "slots.lock"));
    lock.exec(`PRAGMA busy_timeout = ${waitMs}`);
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock?.close();
    throw new Error(`could not take the Codex slot lock (${error instanceof Error ? error.message : String(error)})`);
  }
  try {
    return fn();
  } finally {
    lock.close();
  }
}

// `limit` is how many jobs may hold a slot, this one included.
export function reserveSlot(jobId: string, cap: number, limit = cap, now = Date.now()): number | undefined {
  return withSlotLock(() => reserveSlotLocked(jobId, cap, limit, now));
}

// undefined: no such slot file.
function slotBusy(n: number, now: number): boolean | undefined {
  try {
    const holder = readFileSync(slotPath(n), "utf8").trim();
    const record = holder ? readJob(holder) : undefined;
    if (record) return ACTIVE.includes(reconcile(record, now).status);
    // No record yet: a launch in progress (the slot comes just before the
    // record), or one that died first. Reclaim past the grace period, timed
    // from the slot file: one left empty by a death mid-write has no id.
    return !(now - statSync(slotPath(n)).mtimeMs > STARTING_GRACE_MS);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : true; // unreadable: leave it alone
  }
}

function reserveSlotLocked(jobId: string, cap: number, limit: number, now: number): number | undefined {
  const taken = readdirSync(join(alloydHome(), "slots")).filter((name) => /^\d+$/.test(name));
  if (taken.filter((name) => slotBusy(Number(name), now)).length >= limit) return undefined;
  for (let n = 0; n < cap; n++) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(slotPath(n), "wx");
        writeFileSync(fd, jobId);
        closeSync(fd);
        return n;
      } catch {
        const busy = slotBusy(n, now);
        if (busy) break;
        if (busy === false) rmSync(slotPath(n), { force: true }); // a missing one is only retried
      }
    }
  }
  return undefined;
}

// Every slot file, not just 0..cap-1: the cap may have changed since the job took one.
// Never throws, and waits only briefly: callers are finishing or stopping a job,
// and a slot left behind is reclaimed once that job's record is terminal (or,
// with no record, after the grace period).
export function releaseSlot(jobId: string): void {
  let names: string[];
  try {
    names = readdirSync(join(alloydHome(), "slots")).filter((name) => /^\d+$/.test(name));
  } catch {
    return;
  }
  if (names.length === 0) return;
  try {
    withSlotLock(() => releaseLocked(jobId, names), 1000);
  } catch {
    // Left for the next launch to reclaim.
  }
}

function releaseLocked(jobId: string, names: string[]): void {
  for (const name of names) {
    const path = join(alloydHome(), "slots", name);
    try {
      if (readFileSync(path, "utf8").trim() === jobId) rmSync(path, { force: true });
    } catch {
      // Not ours or already gone.
    }
  }
}
