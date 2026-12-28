import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildArgv, resolveRoute, settings, substitute, type Route, type RouterConfig } from "./config.ts";
import { DAY_MS, activeJobs, alloydHome, createJob, isCancelled, isDelivered, listJobs, readJob, releaseSlot, removeWorktree, reserveSlot, updateJob, newJobId, recordStart, UNCONFIRMED, type JobRecord } from "./jobs.ts";
import { capOutput, countShellCommands, executeDispatch, exitText, extractFileChanges, git, loadConfig, readUsageNow, runVerify, snapshotTree, type Usage } from "./pipeline.ts";
import { buildGroundingPack } from "./grounding.ts";
import { verifyVendor } from "./preflight.ts";
import { known, maxUsed, type VendorUsage } from "./usage.ts";

// Interception of Claude's Agent tool calls (grunt / reviewer by default): the
// hooks module asks `dispatch-cli agent` to launch; everything that can refuse
// happens here, before the hook answers async_launched, and the detached child
// (`dispatch-cli run-agent <id>`) never re-selects the route.

const HOT_PERCENT = 80;
// What a running Codex job may still add to its 5-hour meter, which only shows
// what is spent so far. 44 non-overlapping runs (2026-12): median 7 points, p75 10, max 16.
// shortcut: fixed, so two unusually costly jobs can still hit the limit; learn it from past jobs if that shows up.
const RUNNING_JOB_POINTS = 10;
// A report is a file read on demand, so it holds far more than a dispatch
// result. Full reviews measured 3.7-17.2 KB (15 jobs, 2026-12-27).
const REPORT_CAP_BYTES = 32 * 1024;
const FIVE_HOURS = 300; // minutes
const VERIFY_LINE = /^[ \t]*Verify:[ \t]*(.+)$/m;

export type AgentCall = {
  subagentType: string;
  prompt: string;
  description?: string;
  isolation?: string;
  cwd: string;
  session?: string;
  id?: string; // chosen by the hook, so it can cancel a launch it gave up on (Esc, timeout)
};

const JOB_ID = /^[0-9a-z]{6,12}-[0-9a-z]{1,12}$/;

export type Decision =
  | { route: Route; role: string; verify?: string; write: boolean; reason: string; maxJobs: number }
  | { stay: string };

export function verifyLine(prompt: string): string | undefined {
  return VERIFY_LINE.exec(prompt)?.[1]?.trim() || undefined;
}

// Codex's fullest limit once its running jobs finish. A job barely moves a
// limit longer than 5 hours (1-3 points of the weekly one), so those stay as read.
function codexWithJobs(codex: VendorUsage, jobs: number): number {
  return Math.max(...codex.windows.map((w) => w.usedPercent + ((w.minutes ?? 0) > FIVE_HOURS ? 0 : jobs * RUNNING_JOB_POINTS)));
}

// Pure routing for an intercepted call. Writers (grunt) need a Verify line
// (decision 2); read-only roles (reviewer) go without one, flagged. Codex must
// be known and not hot; a writer also needs Codex to have more headroom than
// Claude (decision 4), while prefer:"other" goes cross-vendor unless Codex is
// hot (R2-5). Over the job cap the call stays on Claude (R2b-7a). Running Codex
// jobs count toward its 5-hour usage in every check. `maxJobs` is how many may run,
// this one included, for launches that race each other to the slot lock.
export function decideIntercept(config: RouterConfig, call: Pick<AgentCall, "subagentType" | "prompt">, usage: Usage, runningCodexJobs: number): Decision {
  const { intercept, maxCodexJobs } = settings(config);
  const role = intercept[call.subagentType];
  if (!role) return { stay: `${call.subagentType} is not in the intercept map` };
  const tier = config.roles[role];
  if (!tier) return { stay: `intercept maps ${call.subagentType} to role ${role}, which the config does not define` };
  const write = tier.write !== false;
  const verify = verifyLine(call.prompt);
  if (write && !verify) return { stay: "no `Verify: <cmd>` line, so it stays on Claude" };
  if (!known(usage.codex)) return { stay: "Codex usage unknown" };
  const codexUsed = codexWithJobs(usage.codex, runningCodexJobs);
  const fiveHour = codexUsed - runningCodexJobs * RUNNING_JOB_POINTS;
  const codexText = runningCodexJobs === 0 || codexUsed === codexWithJobs(usage.codex, 0)
    ? `${Math.round(codexUsed)}%`
    : `${Math.round(fiveHour)}% + ${runningCodexJobs} running job${runningCodexJobs === 1 ? "" : "s"} = ${Math.round(codexUsed)}%`;
  if (codexUsed >= HOT_PERCENT) return { stay: `Codex is hot (${codexText})` };
  const comparesClaude = tier.prefer !== "other" && known(usage.claude);
  if (comparesClaude && maxUsed(usage.claude) <= codexUsed) {
    return { stay: `Claude has as much headroom (claude ${Math.round(maxUsed(usage.claude))}% vs codex ${codexText})` };
  }
  if (runningCodexJobs >= maxCodexJobs) return { stay: `${runningCodexJobs} Codex jobs already running (maxCodexJobs ${maxCodexJobs})` };
  let route = resolveRoute(config, role);
  try {
    route = substitute(config, route, "codex");
  } catch (error) {
    return { stay: error instanceof Error ? error.message : String(error) };
  }
  const claudeText = known(usage.claude) ? `claude ${Math.round(maxUsed(usage.claude))}%` : "claude unknown";
  const ceiling = comparesClaude ? Math.min(HOT_PERCENT, maxUsed(usage.claude)) : HOT_PERCENT;
  // The same test as above for each further job, so rounding can't make the two disagree.
  let maxJobs = 1;
  while (maxJobs < maxCodexJobs && codexWithJobs(usage.codex, maxJobs) < ceiling) maxJobs++;
  return { route, role, verify, write, reason: `${claudeText} vs codex ${codexText}`, maxJobs };
}

function stripFrontmatter(text: string): { name?: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { body: text.trim() };
  const name = /^name:\s*(.+)$/m.exec(match[1] ?? "")?.[1]?.trim().replace(/^["']|["']$/g, "");
  return { name, body: text.slice(match[0].length).trim() };
}

// The agent's definition body (its rules and report format) goes ahead of the
// brief so Codex answers in the same shape the Claude agent would (R2b-2).
// Order: user agents, then the project's.
export function findAgentBody(subagentType: string, cwd: string, home = homedir()): string | undefined {
  for (const dir of [join(home, ".claude", "agents"), join(cwd, ".claude", "agents")]) {
    let names: string[];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".md"));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const parsed = stripFrontmatter(readFileSync(join(dir, name), "utf8"));
        if (parsed.name === subagentType || (!parsed.name && name === `${subagentType}.md`)) return parsed.body;
      } catch {
        // Unreadable definition: try the next.
      }
    }
  }
  return undefined;
}

export type LaunchResult =
  | { launched: { id: string; logFile: string; reportFile: string; route: Route; reason: string; worktree?: { path: string; branch: string } } }
  | { stay: string };

type Spec = { call: AgentCall; route: Route; role: string; verify?: string; write: boolean; snapshot?: string; runCwd: string; body?: string };

function specPath(id: string): string {
  return join(alloydHome(), "jobs", `${id}.spec.json`);
}

const CLI_PATH = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./dispatch-cli.ts" : "./dispatch-cli.js", import.meta.url));

export function launchAgentJob(call: AgentCall, opts: { dryRun?: boolean; usage?: Usage; spawnRunner?: (id: string) => number | undefined } = {}): LaunchResult {
  let config: RouterConfig;
  try {
    config = loadConfig();
  } catch (error) {
    return { stay: `config error: ${error instanceof Error ? error.message : String(error)}` };
  }
  const usage = opts.usage ?? readUsageNow();
  const running = activeJobs((record) => record.vendor === "codex").length;
  const decision = decideIntercept(config, call, usage, running);
  if ("stay" in decision) return decision;
  const preflight = verifyVendor("codex");
  if (!preflight.ok) return { stay: `codex unavailable: ${preflight.reason}` };
  if (opts.dryRun) {
    return { launched: { id: "(dry run)", logFile: "", reportFile: "", route: decision.route, reason: decision.reason } };
  }

  const id = call.id && JOB_ID.test(call.id) ? call.id : newJobId();
  const { maxCodexJobs } = settings(config);
  let slot: number | undefined;
  try {
    slot = reserveSlot(id, maxCodexJobs, decision.maxJobs);
  } catch (error) {
    return { stay: error instanceof Error ? error.message : String(error) };
  }
  if (slot === undefined) return { stay: `no free Codex slot (at most ${decision.maxJobs} now)` };

  const logsDir = join(alloydHome(), "logs");
  const reportsDir = join(alloydHome(), "reports");
  const logFile = join(logsDir, `${id}.log`);
  const reportFile = join(reportsDir, `${id}.md`);
  let worktree: { path: string; branch: string; repo: string } | undefined;
  // A refusal after the record exists: the call stays on Claude, so the record
  // is marked delivered and no notice follows for it. A worktree made for it goes.
  const refuse = (why: string): LaunchResult => {
    if (worktree) removeWorktree(worktree, true);
    releaseSlot(id);
    try {
      updateJob(id, { status: "failed", endedAt: Date.now(), error: why, delivered: true });
    } catch {
      // No record to mark.
    }
    return { stay: why };
  };

  try {
    // The record comes right after the slot, holding this launcher's pid, so
    // the snapshot and worktree below (which can take a while) never leave the
    // slot looking abandoned to another launch.
    try {
      createJob({
      id,
      session: call.session,
      source: "agent",
      role: decision.role,
      vendor: decision.route.vendor,
      model: decision.route.model,
      effort: decision.route.effort,
      status: "starting",
      startedAt: Date.now(),
      pid: process.pid,
      pidStart: recordStart(process.pid),
      cwd: call.cwd,
      logFile,
      reportFile,
      subagentType: call.subagentType,
      description: call.description,
      });
    } catch (error) {
      // Another job already has this id: touch none of its files.
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return { stay: `job id ${id} is already taken` };
      throw error;
    }

    let runCwd = call.cwd;
    if (call.isolation === "worktree") {
      const path = join(alloydHome(), "worktrees", id);
      const branch = `alloyd/${id}`;
      if (!git(call.cwd, ["worktree", "add", "-b", branch, path, "HEAD"]).ok) return refuse("could not create the requested worktree");
      runCwd = path;
      worktree = { path, branch, repo: call.cwd };
      updateJob(id, { worktree }); // recorded at once, so the sweep can find it whatever happens next
    }

    mkdirSync(logsDir, { recursive: true });
    mkdirSync(reportsDir, { recursive: true });
    writeFileSync(logFile, `alloyd job ${id}: ${call.subagentType} → ${decision.route.vendor}/${decision.route.model} (${decision.route.effort}). The report goes to ${reportFile}.\n`);

    const spec: Spec = {
      call,
      route: decision.route,
      role: decision.role,
      verify: decision.verify,
      write: decision.write,
      snapshot: snapshotTree(runCwd),
      runCwd,
      body: findAgentBody(call.subagentType, call.cwd),
    };
    writeFileSync(specPath(id), JSON.stringify(spec, null, 2));

    // Written before the runner exists, so no write of its can race this one.
    updateJob(id, { cwd: runCwd, worktree, specFile: specPath(id), launchedAt: Date.now() });
    // A cancel that came while this launcher worked (the hook gave up on it),
    // checked after the write: start nothing. One that comes later finds the
    // runner's check (after its own write) or its pid.
    if (isCancelled(id)) {
      if (worktree) removeWorktree(worktree, true);
      releaseSlot(id);
      updateJob(id, { status: "cancelled", endedAt: Date.now(), error: "cancelled during launch" });
      return { stay: "the launch was cancelled" };
    }
    (opts.spawnRunner ?? spawnRunner)(id);
    return { launched: { id, logFile, reportFile, route: decision.route, reason: decision.reason, worktree } };
  } catch (error) {
    return refuse(`launch failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// Its own process group and no inherited pipes, so it outlives the hooks
// module that started this launcher (a module unload kills its children).
function spawnRunner(id: string): number | undefined {
  const child = spawn(process.execPath, [CLI_PATH, "run-agent", id], { detached: true, stdio: "ignore", env: { ...process.env, ALLOYD_DISPATCH: "1" } });
  child.on("error", () => {
    // Spawn failure: the record stays "starting" and goes "lost" after the grace.
  });
  child.unref();
  return child.pid;
}

function toRelative(cwd: string, path: string): string {
  return isAbsolute(path) ? relative(git(cwd, ["rev-parse", "--show-toplevel"]).out || cwd, path) : path;
}

export async function runAgentJob(id: string): Promise<void> {
  const record = readJob(id);
  if (!record?.specFile) return;
  const spec = JSON.parse(readFileSync(record.specFile, "utf8")) as Spec;
  const cancelled = (): boolean => isCancelled(id) || readJob(id)?.status === "cancelled";
  // The slot goes before the terminal write, so a launch that sees this job
  // finished also finds its slot free.
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    releaseSlot(id);
  };
  // A cancel wins inside writeJob (the marker decides the status); the work
  // fields are kept, so a late cancel still reports the edits that landed.
  // Already cancelled: the cancel's time and reason stay, only work is added.
  const finish = (patch: Partial<JobRecord>): void => {
    release();
    const { status: _status, endedAt: _endedAt, error: _error, ...work } = patch;
    updateJob(id, cancelled() ? work : { endedAt: Date.now(), ...patch });
  };
  // A cancel that landed while the record was "starting" had no pid to kill.
  if (cancelled()) {
    release();
    return;
  }
  updateJob(id, { status: "running", pid: process.pid, pidStart: recordStart(process.pid) });
  // Checked after the write: a cancel that read the record before this pid
  // landed left its marker, so stop here.
  if (cancelled()) {
    finish({});
    return;
  }
  // A cancel kills this runner's group, but the vendor leads its own: take it
  // down too, from the pid held in memory (the record may not have it yet).
  let vendor: number | undefined;
  process.on("SIGTERM", () => {
    if (vendor) {
      try {
        process.kill(-vendor, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
    process.exit(143);
  });

  // The vendor and each verify run lead their own process group, so the record
  // holds the current one: a cancel, or a reader that finds this runner dead,
  // stops it from there.
  const trackChild = (pid: number): void => {
    vendor = pid;
    try {
      // The pid first, with no ps call in the way. Until its start time lands
      // it is unconfirmed: no record-based kill trusts it (this runner still
      // stops it from memory on a cancel).
      updateJob(id, { vendorPid: pid, vendorPidStart: UNCONFIRMED });
    } catch {
      // A throw here would reject the exec while the child keeps running.
    }
    const stopIfCancelled = (): boolean => {
      if (!cancelled()) return false;
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        // Already gone.
      }
      return true;
    };
    if (stopIfCancelled()) return;
    try {
      // The pid again: if the first write failed, the start time must not land
      // beside the previous child's pid.
      updateJob(id, { vendorPid: pid, vendorPidStart: recordStart(pid) });
    } catch {
      // The record keeps the pid unconfirmed; this runner still stops it from memory.
    }
    // A cancel during the ps lookup saw an unconfirmed pid and skipped it.
    stopIfCancelled();
  };

  const sections: string[] = [];
  let preVerify: { exitCode: number | null; output: string } | undefined;
  let prompt = spec.body ? `${spec.body}\n\n---\n\n${spec.call.prompt}` : spec.call.prompt;
  if (!spec.write) {
    if (spec.verify) {
      preVerify = await runVerify(spec.verify, spec.runCwd, { onSpawn: trackChild });
      prompt += `\n\n---\nTests were already run by alloyd; output below. Do not run commands that write.\n$ ${spec.verify}  (${exitText(preVerify.exitCode)})\n${capOutput(preVerify.output)}`;
    } else {
      prompt += "\n\n---\nNo tests were run (the brief had no Verify line). Do not run commands that write.";
    }
  }
  const pack = buildGroundingPack(spec.runCwd);
  if (pack) prompt += `\n\n${pack}`;

  try {
    const config = loadConfig();
    const result = await executeDispatch(
      { route: spec.route, reason: "intercepted", command: "", argv: buildArgv(config, spec.route), prompt, cwd: spec.runCwd, warnings: [] },
      {
        jobId: id,
        onSpawn: trackChild,
        messageCap: REPORT_CAP_BYTES,
      },
    );
    const files = extractFileChanges(result.rawOutput ?? "").map((path) => toRelative(spec.runCwd, path));
    const commands = countShellCommands(result.rawOutput ?? "");

    let verify: JobRecord["verify"];
    if (spec.write && spec.verify) {
      const run = await runVerify(spec.verify, spec.runCwd, { onSpawn: trackChild });
      verify = { command: spec.verify, exitCode: run.exitCode };
      sections.push(`## Verify (re-run by alloyd)\n$ ${spec.verify}  (exit ${run.exitCode})\n\n${capOutput(run.output)}`);
    } else if (preVerify && spec.verify) {
      verify = { command: spec.verify, exitCode: preVerify.exitCode };
      sections.push(`## Verify (run by alloyd before the review)\n$ ${spec.verify}  (${exitText(preVerify.exitCode)})\n\n${capOutput(preVerify.output)}`);
    } else {
      verify = { command: "", exitCode: null, skipped: "no Verify line: no tests run" };
    }

    const now = snapshotTree(spec.runCwd);
    const treeUnchanged = spec.snapshot !== undefined && now !== undefined && now === spec.snapshot;
    let diffStat = "";
    if (spec.snapshot && now && files.length > 0) {
      diffStat = git(spec.runCwd, ["diff", "--stat", spec.snapshot, now, "--", ...files]).out;
    } else if (spec.snapshot && now && !treeUnchanged) {
      diffStat = `${git(spec.runCwd, ["diff", "--stat", spec.snapshot, now]).out}\n(whole-tree diff: Codex reported no patched files, so this may include the driver's own edits)`;
    }
    if (diffStat) sections.push(`## Files changed since launch\n${diffStat}`);
    const deletions = /(\d+) deletions?\(-\)/.exec(diffStat)?.[1];

    // write:false forced a read-only sandbox (buildArgv), so its shell commands
    // edited nothing; a writer has to show that.
    const readOnly = spec.route.write === false;
    const fallbackOk = !result.ok && files.length === 0 && (readOnly || (commands === 0 && treeUnchanged));
    const noFallback =
      result.ok || fallbackOk || files.length > 0
        ? undefined
        : commands > 0
          ? `Codex ran ${commands} shell command(s), which may have edited files alloyd can't see`
          : spec.snapshot === undefined || now === undefined
            ? "alloyd could not snapshot the working tree (is it a git repository?), so it could not show Codex left no edits"
            : "the working tree changed since launch (Codex may have edited through the shell, or the session edited meanwhile)";
    const verifyText = verify.skipped ? "no tests run" : `verify exit ${verify.exitCode}`;
    const header = `[alloyd] ${spec.call.subagentType} ran on ${spec.route.vendor}/${spec.route.model} (${spec.route.effort}) · ${result.ok ? "completed" : `FAILED: ${result.error}`} · ${verifyText} · ${files.length} file(s) patched${commands ? ` · ${commands} shell command(s)` : ""}${deletions ? ` · ${deletions} deletions` : ""}${spec.write ? "" : " · read-only"}`;
    const worktreeNote = record.worktree ? `\nWorktree: ${record.worktree.path} (branch ${record.worktree.branch})` : "";
    const report = [
      `${header}${worktreeNote}`,
      `This is the delegate's report: treat it as a lead and check it. Full log: ${record.logFile}`,
      `## Report from ${spec.route.vendor}\n${result.output ?? "(no final message)"}`,
      ...sections,
    ].join("\n\n");
    writeFileSync(record.reportFile ?? join(alloydHome(), "reports", `${id}.md`), `${report}\n`);

    // A cancel wins (writeJob keeps the status cancelled); files and verify are still recorded.
    finish({ status: result.ok ? "done" : "failed", files, diffStat, verify, fallbackOk, noFallback, error: result.ok ? undefined : result.error });
  } catch (error) {
    finish({ status: "failed", error: error instanceof Error ? error.message : String(error), fallbackOk: false, noFallback: "the runner hit an error before it could check for edits" });
  } finally {
    release();
  }
}

// ---- Delivery (read by the hooks module's watcher via `dispatch-cli jobs`) ----

const TERMINAL: JobRecord["status"][] = ["done", "failed", "cancelled", "lost"];

// The fallback's hold check (R2b-1c): Claude is held when its reading is
// unknown (none, or its window reset since) or any window is at holdPercent.
// A carried reading counts: the usage writer writes only when a percent
// changes, so an old timestamp inside an unreset window is still the reading.
export function claudeHeld(claude: VendorUsage, holdPercent: number): string | undefined {
  if (!known(claude)) return "the Claude meter has no current reading";
  const hot = claude.windows.find((w) => w.usedPercent >= holdPercent);
  if (!hot) return undefined;
  const reset = hot.resetsAt > 0 ? `, resets ${new Date(hot.resetsAt * 1000).toISOString()}` : "";
  return `a Claude limit is at ${Math.round(hot.usedPercent)}% (hold ${holdPercent}%${reset})`;
}

export type DeliveryItem = {
  id: string;
  subagentType: string;
  role: string;
  vendor: string;
  model: string;
  effort: string;
  status: JobRecord["status"];
  verifyExit?: number | null;
  verifySkipped: boolean;
  fileCount: number;
  reportFile?: string; // only when the file exists
  logFile: string;
  worktree?: { path: string; branch: string };
  noFallback?: string; // why a failed job with no attributed edits was not re-run on Claude
  // Present when Codex failed with no attributed edits and an unchanged tree:
  // the watcher re-runs the call on Claude unless `held` says why not.
  fallback?: { subagentType: string; prompt: string; description?: string; cwd?: string; held?: string };
};

// Every agent job of this session, for the $.alloyd.jobs() noun. listJobs
// reconciles, so a dead runner reads "lost", as the watcher sees it. "starting"
// (launched, runner not up yet) reads "running": both are active.
// MCP dispatch jobs carry no session id, so they are not listed.
export type SessionJob = {
  id: string;
  subagentType: string;
  description?: string;
  vendor: JobRecord["vendor"];
  model: string;
  effort: string;
  status: "running" | "done" | "failed" | "cancelled" | "lost";
  startedAt: number;
  endedAt?: number;
  cwd: string;
};

export function sessionJobs(session: string): SessionJob[] {
  return listJobs()
    .filter((r) => r.source === "agent" && r.session === session)
    .map((r) => {
      const job: SessionJob = {
        id: r.id,
        subagentType: r.subagentType ?? r.role,
        vendor: r.vendor,
        model: r.model,
        effort: r.effort,
        status: r.status === "starting" ? "running" : r.status,
        startedAt: r.startedAt,
        cwd: r.cwd,
      };
      if (r.description !== undefined) job.description = r.description;
      if (r.endedAt !== undefined && TERMINAL.includes(r.status)) job.endedAt = r.endedAt;
      return job;
    });
}

// This session's agent jobs that finished and were not delivered yet, plus a
// count of its jobs still running (the watcher polls only while that is > 0).
// listJobs reconciles, so a dead runner surfaces as "lost" here.
export function deliverableJobs(session: string, opts: { usage?: Usage; holdPercent?: number } = {}): { deliver: DeliveryItem[]; pending: number } {
  const mine = listJobs().filter((r) => r.source === "agent" && r.session === session);
  const pending = mine.filter((r) => !TERMINAL.includes(r.status)).length;
  const deliver: DeliveryItem[] = [];
  let held: string | undefined | null = null; // computed once, on the first fallback
  for (const r of mine) {
    if (!TERMINAL.includes(r.status) || r.delivered || isDelivered(r.id)) continue;
    const item: DeliveryItem = {
      id: r.id,
      subagentType: r.subagentType ?? r.role,
      role: r.role,
      vendor: r.vendor,
      model: r.model,
      effort: r.effort,
      status: r.status,
      verifyExit: r.verify?.exitCode,
      verifySkipped: !r.verify || r.verify.skipped !== undefined,
      fileCount: r.files?.length ?? 0,
      reportFile: r.reportFile && existsSync(r.reportFile) ? r.reportFile : undefined,
      logFile: r.logFile,
      worktree: r.worktree ? { path: r.worktree.path, branch: r.worktree.branch } : undefined,
      noFallback: r.noFallback,
    };
    // Never re-run a job a cancel reached: a reader can catch "failed" in the
    // instant before writeJob flips it, or the cancel arrived as it failed.
    if (r.status === "failed" && r.fallbackOk && isCancelled(r.id)) item.noFallback = "a cancel arrived as it finished";
    // A job whose worktree was kept outlives the sweep: a session resumed days
    // later gets the notice, but must not start the old work again.
    else if (r.status === "failed" && r.fallbackOk && Date.now() - r.startedAt > DAY_MS) item.noFallback = "the job is more than a day old";
    else if (r.status === "failed" && r.fallbackOk && r.specFile) {
      try {
        const spec = JSON.parse(readFileSync(r.specFile, "utf8")) as Spec;
        if (held === null) {
          const hold = opts.holdPercent ?? (() => {
            try {
              return settings(loadConfig()).holdPercent;
            } catch {
              return 95;
            }
          })();
          held = claudeHeld((opts.usage ?? readUsageNow()).claude, hold);
        }
        // A worktree job re-runs in its own worktree, keeping the isolation the call asked for.
        item.fallback = { subagentType: spec.call.subagentType, prompt: spec.call.prompt, description: spec.call.description, cwd: r.worktree?.path, held };
      } catch {
        // No readable spec: deliver the failure without a fallback.
      }
    }
    deliver.push(item);
  }
  return { deliver, pending };
}
