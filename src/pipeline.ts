import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, fstatSync, globSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBrief, renderBrief } from "./brief.ts";
import { buildGroundingPack } from "./grounding.ts";
import { buildArgv, parseConfig, substitute, type Route, type RouterConfig } from "./config.ts";
import { alloydHome, newJobId } from "./jobs.ts";
import { selectRoute } from "./policy.ts";
import { verifyVendor, type Preflight } from "./preflight.ts";
import { probeVendor } from "./probe.ts";
import { loadCodexModels, stalenessWarnings } from "./staleness.ts";
import { applyRefusal, isStale, parseClaudeUsage, parseCodexRefusal, parseCodexUsage, type CodexRefusal, type Vendor, type VendorUsage } from "./usage.ts";

const TTL_SECONDS = 10 * 60;
export const DISPATCH_TIMEOUT_MS = 30 * 60 * 1000;
const VERIFY_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_CAP_BYTES = 6144;
const CLAUDE_FILE = process.env.ALLOYD_CLAUDE_FILE ?? join(homedir(), ".claude", "usage-status.json");
const CODEX_GLOB = process.env.ALLOYD_CODEX_GLOB ?? join(homedir(), ".codex", "sessions", "**", "rollout-*.jsonl");

export type Usage = { claude: VendorUsage; codex: VendorUsage };
export type DispatchExecOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  route: Route;
  reason: string;
  input: string; // the prompt, written to stdin
  onSpawn?: (pid: number) => void;
};
// output = combined stdout+stderr for display; stdout alone (when the exec
// separates the streams) is what extractFinalMessage parses, so vendor stderr
// can't corrupt the JSON parse.
export type DispatchExecResult = { output: string; stdout?: string; exitCode: number };
export type DispatchExec = (argv: string[], options: DispatchExecOptions) => Promise<DispatchExecResult>;
export type DispatchResult = {
  ok: boolean;
  route?: Route;
  reason: string;
  command: string;
  cwd?: string;
  warnings?: string[];
  output?: string; // capped; the full text is in logFile
  logFile?: string;
  error?: string;
  exitCode?: number;
  keepInSession?: boolean;
  check?: Check; // brief dispatches only: what alloyd ran and saw itself
};
// `header` is one line for the top of the result; `details` holds the verify
// output and the diff stat.
export type Check = { header: string; details: string; verifyExit?: number | null; diffStat?: string };

function unknown(vendor: Vendor): VendorUsage {
  return { vendor, windows: [], freshnessTs: 0, stale: true };
}

// Past the TTL, a reading still counts while its tightest window has not reset:
// a stale reading means that vendor's CLI has not run here since, so nothing on
// this machine has spent it. It is a lower bound (use from another device is
// not seen), which is why it is flagged `carried`.
export function carryForward(usage: VendorUsage, now: number): VendorUsage {
  if (!usage.stale || usage.windows.length === 0) return usage;
  const resets = usage.windows.map((w) => w.resetsAt).filter((t) => t > 0);
  if (resets.length === 0 || now >= Math.min(...resets)) return usage;
  return { ...usage, stale: false, carried: true };
}

// A Codex window past its reset reads 0% until Codex runs again, by the same
// lower-bound reasoning as carryForward. Calling it unknown made every open
// session probe at each 5-hour reset, and each probe started the next window.
// Codex only: a Claude reading past its reset still holds a fallback (R2b-1c).
export function rollResets(usage: VendorUsage, now: number): VendorUsage {
  const past = (w: { resetsAt: number }): boolean => w.resetsAt > 0 && now >= w.resetsAt;
  if (!usage.windows.some(past) || usage.windows.some((w) => !(w.resetsAt > 0))) return usage;
  return { ...usage, windows: usage.windows.map((w) => (past(w) ? { ...w, usedPercent: 0, resetsAt: 0 } : w)), stale: false, carried: true };
}

function readClaude(now: number): VendorUsage {
  try {
    const usage = parseClaudeUsage(readFileSync(CLAUDE_FILE, "utf8"));
    if (usage.windows.length === 0 || isStale(usage.freshnessTs, now, TTL_SECONDS)) usage.stale = true;
    return usage;
  } catch {
    return unknown("claude");
  }
}

function recentCodexRollouts(): string[] {
  return globSync(CODEX_GLOB)
    .map((path) => ({ path, mtime: statSync(path).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 20) // several runs can start (or fail) at once, before any holds a reading
    .map(({ path }) => path);
}

function readCodexRollout(path: string): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const offset = Math.max(0, size - 262144);
    const buffer = Buffer.alloc(size - offset);
    readSync(fd, buffer, 0, buffer.length, offset);
    const text = buffer.toString("utf8");
    // 256KB tail; raise if real rollout rate_limits lines ever fall outside it.
    if (offset === 0) return text;
    const firstNewline = text.indexOf("\n");
    return firstNewline === -1 ? "" : text.slice(firstNewline + 1);
  } finally {
    closeSync(fd);
  }
}

function readCodex(now: number): VendorUsage {
  return carryForward(rollResets(readCodexRollouts(now), now), now);
}

function readCodexRollouts(now: number): VendorUsage {
  try {
    // The newest reading, not the newest file: a busy older run can touch its
    // rollout after another run logged a later reading.
    let usage = unknown("codex");
    let refusal: CodexRefusal | undefined;
    for (const path of recentCodexRollouts()) {
      const text = readCodexRollout(path);
      const refused = parseCodexRefusal(text);
      if (refused && refused.ts > (refusal?.ts ?? 0)) refusal = refused;
      const reading = parseCodexUsage(text);
      if (reading.windows.length > 0 && (usage.windows.length === 0 || reading.freshnessTs > usage.freshnessTs)) usage = reading;
    }
    usage = applyRefusal(usage, refusal, now);
    if (usage.windows.length > 0 && isStale(usage.freshnessTs, now, TTL_SECONDS)) usage.stale = true;
    return usage;
  } catch {
    return unknown("codex");
  }
}

export function readUsageNow(now = Date.now() / 1000): Usage {
  return { claude: carryForward(readClaude(now), now), codex: readCodex(now) };
}

// Probes only when Codex has no usable reading at all. One carried within its
// window, or rolled past its reset, is not worth a probe.
export async function readUsage(opts: { probe: boolean; config?: RouterConfig }): Promise<Usage> {
  const now = Date.now() / 1000;
  const usage = readUsageNow(now);
  if (opts.probe && usage.codex.stale && verifyVendor("codex").ok) {
    const model = cheapModel(opts.config, "codex") ?? "gpt-6-luna";
    console.error(`probing codex with ${model} (no usable reading)…`);
    await probeVendor("codex", model);
    usage.codex = readCodex(Date.now() / 1000); // after a failed probe too: a refusal is a reading
  }
  return usage;
}

function cheapModel(config: RouterConfig | undefined, vendor: Vendor): string | undefined {
  return config?.bands.find((band) => band.name === "cheap")?.models[vendor] ?? config?.bands.at(-1)?.models[vendor];
}

const SHIPPED_CONFIG = fileURLToPath(new URL("../config/default.json", import.meta.url));

// ALLOYD_CONFIG, else the personalized ~/.claude/alloyd/active.json, else the
// shipped default. An MCP server spawned without the shell profile used to miss
// ALLOYD_CONFIG and fail every personal role with "unknown role".
export function configPath(): string {
  if (process.env.ALLOYD_CONFIG) return process.env.ALLOYD_CONFIG;
  const active = join(alloydHome(), "active.json");
  return existsSync(active) ? active : SHIPPED_CONFIG;
}

export function loadConfig(): RouterConfig {
  return parseConfig(readFileSync(configPath(), "utf8"));
}

export function driverFromEnv(env: NodeJS.ProcessEnv = process.env): Vendor | undefined {
  return env.ALLOYD_DRIVER === "claude" || env.ALLOYD_DRIVER === "codex" ? env.ALLOYD_DRIVER : undefined;
}

// No shell: argv straight to the vendor CLI, prompt on stdin. The child leads its
// own process group so an overrun kills the vendor and everything it started.
export function defaultExec(argv: string[], options: DispatchExecOptions): Promise<DispatchExecResult> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = argv;
    if (!cmd) {
      reject(new Error("empty dispatch command"));
      return;
    }
    const child = spawn(cmd, args, { cwd: options.cwd, env: options.env, detached: true });
    if (child.pid) options.onSpawn?.(child.pid);
    child.stdin.on("error", () => {
      // The vendor may exit before reading stdin; the close handler reports it.
    });
    child.stdin.end(options.input);
    let stdout = "";
    let stderr = "";
    let settled = false;
    const output = (): string => `${stdout}${stderr}`;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      (error as Error & { output?: string }).output = output();
      reject(error);
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill();
      }
      fail(new Error(`dispatch timed out after ${options.timeout}ms`));
    }, options.timeout);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", fail);
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ output: output(), stdout, exitCode: code ?? 1 });
    });
  });
}

export function formatRouteSummary(route: Route, reason: string, extra: { cwd?: string; warnings?: string[] } = {}): string {
  const folder = extra.cwd ? ` in ${extra.cwd}` : "";
  const warnings = (extra.warnings ?? []).map((warning) => `\n⚠ ${warning}`).join("");
  return "→ " + route.role + ": " + route.vendor + "/" + route.model + " (" + route.effort + ")" + folder + " — " + reason + warnings;
}

// Head + tail, so the report's start and its conclusion both survive. The full
// text stays in the log file whose path the caller prints.
export function capOutput(text: string, logFile?: string, cap = OUTPUT_CAP_BYTES): string {
  const bytes = Buffer.byteLength(text);
  if (bytes <= cap) return text;
  const buffer = Buffer.from(text);
  const half = Math.floor(cap / 2);
  const head = buffer.subarray(0, half).toString("utf8");
  const tail = buffer.subarray(bytes - half).toString("utf8");
  const pointer = logFile ? ` (full output: ${logFile})` : "";
  return `${head}\n\n… ${bytes - 2 * half} bytes omitted${pointer} …\n\n${tail}`;
}

export function writeLog(id: string, text: string): string | undefined {
  try {
    const dir = join(alloydHome(), "logs");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${id}.log`);
    writeFileSync(path, text);
    return path;
  } catch {
    return undefined;
  }
}

function codexEvents(text: string): Array<Record<string, any>> {
  const events: Array<Record<string, any>> = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") events.push(parsed);
    } catch {
      // One bad line must not throw away the rest of the stream.
    }
  }
  return events;
}

export function extractFinalMessage(vendor: Vendor, text: string): string {
  if (vendor === "claude") {
    try {
      const parsed = JSON.parse(text) as { result?: unknown };
      return typeof parsed.result === "string" ? parsed.result : text;
    } catch {
      return text;
    }
  }
  let finalMessage: string | undefined;
  for (const event of codexEvents(text)) {
    if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
      finalMessage = event.item.text;
    }
    if (event.msg?.type === "agent_message" && typeof event.msg.message === "string") {
      finalMessage = event.msg.message;
    }
  }
  return finalMessage ?? text;
}

// Paths Codex's patch tool reported (file_change items). Edits made through
// shell commands arrive as command_execution items and are not listed here.
export function extractFileChanges(text: string): string[] {
  const paths = new Set<string>();
  for (const event of codexEvents(text)) {
    if (event.type !== "item.completed" || event.item?.type !== "file_change") continue;
    for (const change of Array.isArray(event.item.changes) ? event.item.changes : []) {
      if (typeof change?.path === "string") paths.add(change.path);
    }
  }
  return [...paths];
}

// Why Codex itself says the run failed: its turn.failed event, else its last
// top-level error event. One line, capped.
export function extractVendorError(vendor: Vendor, text: string): string | undefined {
  if (vendor !== "codex") return undefined;
  let failed: unknown;
  let error: unknown;
  for (const event of codexEvents(text)) {
    if (event.type === "turn.failed") failed = event.error?.message;
    if (event.type === "error") error = event.message;
  }
  const message = [failed, error].find((m): m is string => typeof m === "string" && m.trim() !== "");
  return message?.replace(/\s+/g, " ").trim().slice(0, 500);
}

// Shell commands can edit files that leave no file_change event (and, under
// workspace-write, outside the repo in /tmp or $TMPDIR, where no snapshot sees them).
// A command cut off by a timeout or crash has only its item.started event, so
// both count, once per item id.
export function countShellCommands(text: string): number {
  const commands = codexEvents(text).filter((event) => (event.type === "item.started" || event.type === "item.completed") && event.item?.type === "command_execution");
  return new Set(commands.map((event) => event.item.id ?? event)).size;
}

export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): { ok: boolean; out: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: env ? { ...process.env, ...env } : process.env, maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, out: (result.stdout ?? "").trimEnd() } // trimEnd: diff --stat lines start with a space;
}

// A tree object of the working tree as it is now, built in a throwaway index
// seeded from the real one (so unchanged files aren't rehashed); the real index
// is never touched.
// ponytail: gitignored paths are invisible to the snapshot (and so to the
// fallback guard); a delegate that only edits ignored files looks like "no edits".
// ponytail: `add -A` writes loose objects for untracked files into the real
// object database; git gc prunes them once unreachable.
// Never throws: a failed snapshot only means no diff.
export function snapshotTree(cwd: string): string | undefined {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.out) return undefined;
  const indexPath = git(top.out, ["rev-parse", "--git-path", "index"]);
  const realIndex = indexPath.ok ? (isAbsolute(indexPath.out) ? indexPath.out : join(top.out, indexPath.out)) : "";
  const tmpIndex = join(alloydHome(), "tmp", `index-${newJobId()}`);
  try {
    mkdirSync(join(alloydHome(), "tmp"), { recursive: true });
    if (realIndex && existsSync(realIndex)) copyFileSync(realIndex, tmpIndex);
    const env = { GIT_INDEX_FILE: tmpIndex };
    if (!git(top.out, ["add", "-A"], env).ok) return undefined;
    const tree = git(top.out, ["write-tree"], env);
    return tree.ok && tree.out ? tree.out : undefined;
  } catch {
    return undefined;
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

// The check command, through the shell, in its own process group so an
// overrun kills everything it started. Async: the MCP server must keep
// answering other calls while a slow test suite runs.
// The group is SIGKILLed when the shell exits or overruns, so nothing the
// check started (an ignored TERM, a backgrounded server) outlives the report
// or edits the tree after the final snapshot.
export function runVerify(
  command: string,
  cwd: string,
  opts: { limitMs?: number; onSpawn?: (pid: number) => void } = {},
): Promise<{ exitCode: number | null; output: string }> {
  const limitMs = opts.limitMs ?? VERIFY_TIMEOUT_MS;
  const keep = 1024 * 1024; // head and rolling tail; capOutput shows far less
  return new Promise((resolve) => {
    let head = "";
    let tail = "";
    let dropped = 0;
    let done = false;
    let pid: number | undefined;
    const killGroup = (): void => {
      try {
        if (pid) process.kill(-pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const finish = (exitCode: number | null, note?: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killGroup();
      const gap = dropped ? `\n… ${dropped} bytes dropped …\n` : "";
      const output = `${head}${gap}${tail}`;
      resolve({ exitCode, output: note ? `${output}\n[alloyd] ${note}` : output });
    };
    const timer = setTimeout(() => finish(null, `verify killed after ${limitMs}ms`), limitMs);
    let child;
    try {
      child = spawn("/bin/sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      finish(null, error instanceof Error ? error.message : String(error));
      return;
    }
    pid = child.pid;
    if (pid) opts.onSpawn?.(pid);
    const append = (chunk: string): void => {
      if (head.length < keep) {
        const room = keep - head.length;
        head += chunk.slice(0, room);
        chunk = chunk.slice(room);
      }
      tail += chunk;
      if (tail.length > keep) {
        dropped += tail.length - keep;
        tail = tail.slice(-keep);
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (code) => finish(code));
  });
}

export function exitText(exitCode: number | null): string {
  return exitCode === null ? "no exit code: killed or failed to start" : `exit ${exitCode}`;
}

export type DispatchOptions = {
  role: string;
  brief?: unknown;
  prompt?: string; // pre-rendered prompt (agent jobs); skips the brief
  dryRun?: boolean;
  probe?: boolean;
  exec?: DispatchExec;
  usage?: Usage;
  verify?: (vendor: Vendor) => Preflight;
  cwd?: string;
  driver?: Vendor | null; // undefined = ALLOYD_DRIVER; null = no driver guard
  forceVendor?: Vendor;
  staleness?: boolean; // false skips `codex debug models` (tests)
};

// gate: set for brief dispatches only (agent jobs run their own checks).
export type PreparedDispatch = {
  route: Route;
  reason: string;
  command: string;
  argv: string[];
  prompt: string;
  cwd: string;
  warnings: string[];
  gate?: { verify?: string; write: boolean };
};

export async function prepareDispatch(opts: DispatchOptions): Promise<DispatchResult | PreparedDispatch> {
  let route: Route | undefined;
  let reason = "";
  const cwd = opts.cwd ?? process.cwd();

  try {
    const brief = opts.prompt === undefined ? parseBrief(opts.brief) : undefined;
    const config = loadConfig();
    const usage = opts.usage ?? await readUsage({ probe: opts.probe ?? true, config });
    const driver = opts.driver === undefined ? driverFromEnv() : opts.driver ?? undefined;
    const selection = selectRoute(config, opts.role, usage, driver);
    route = selection.route;
    reason = selection.reason;
    if (opts.forceVendor && route.vendor !== opts.forceVendor) {
      route = substitute(config, route, opts.forceVendor);
      reason = `${reason}; forced to ${opts.forceVendor}`;
    }
    const models = opts.staleness === false ? undefined : await loadCodexModels();
    const warnings = [...stalenessWarnings(config, models), ...(selection.warn ? [selection.warn] : [])];

    if (driver && route.vendor === driver) {
      return {
        ok: false,
        route,
        reason,
        command: "",
        cwd,
        warnings,
        keepInSession: true,
        error: `${opts.role} resolves to ${driver}, the vendor already driving this session — keep this in-session (do it inline or with a subagent); dispatching would cost the same meter and lose context.`,
        exitCode: 1,
      };
    }

    // ASSUMPTION: Select before preflight so a substituted vendor is always checked.
    const preflight = (opts.verify ?? verifyVendor)(route.vendor);
    if (!preflight.ok) {
      return { ok: false, route, reason, command: "", cwd, warnings, error: preflight.reason, exitCode: 1 };
    }

    const gate = brief ? { verify: brief.verify, write: route.write !== false } : undefined;
    let body = brief ? renderBrief(brief) : opts.prompt ?? "";
    if (gate?.write && gate.verify) body += `\n\n## Verify\nWhen you finish, alloyd runs \`${gate.verify}\` in this folder and reports its exit code. Make it pass.`;
    const pack = buildGroundingPack(cwd);
    const prompt = pack ? `${body}\n\n${pack}` : body;
    const argv = buildArgv(config, route);
    return { route, reason, command: argv.join(" "), argv, prompt, cwd, warnings, ...(gate ? { gate } : {}) };
  } catch (error) {
    return {
      ok: false,
      route,
      reason,
      command: "",
      cwd,
      error: error instanceof Error ? error.message : String(error),
      exitCode: 1,
    };
  }
}

function resultFromExecution(prepared: PreparedDispatch, execution: DispatchExecResult, logFile: string | undefined, messageCap?: number): DispatchResult {
  // Parse the clean stdout when the exec separates it; fall back to combined
  // output for execs that don't (extractFinalMessage tolerates non-JSON).
  const raw = execution.stdout ?? execution.output;
  const message = extractFinalMessage(prepared.route.vendor, raw);
  // No final message returns the raw stream, which keeps the default cap.
  const output = capOutput(message, logFile, message === raw ? undefined : messageCap);
  const base = { ...prepared, logFile, output };
  if (execution.exitCode !== 0) {
    const why = extractVendorError(prepared.route.vendor, raw);
    return { ok: false, ...base, error: `dispatch command exited with code ${execution.exitCode}${why ? `: ${why}` : ""}`, exitCode: execution.exitCode };
  }
  if (output.trim() === "") {
    // A SIGTERM-killed codex exec exits 0 with empty stdout; an empty final
    // message is never a useful success, so surface it as a failure.
    return { ok: false, ...base, error: "dispatch exited 0 but produced no final message (killed or crashed silently?)", exitCode: 1 };
  }
  return { ok: true, ...base, exitCode: 0 };
}

type VerifyRun = { command: string; exitCode: number | null; output: string };

// Pure: the check line and sections from what alloyd ran and diffed.
export function formatCheck(gate: NonNullable<PreparedDispatch["gate"]>, run: { pre?: VerifyRun; post?: VerifyRun; diffStat?: string; noDiff?: string; background?: boolean }): Check {
  const parts: string[] = [];
  const sections: string[] = [];
  let verifyExit: number | null | undefined;
  if (gate.write) {
    if (!gate.verify) parts.push("UNVERIFIED: no brief.verify");
    else if (!run.post) parts.push("UNVERIFIED: dispatch failed, verify not run");
    else {
      verifyExit = run.post.exitCode;
      parts.push(run.post.exitCode === 0 ? "verify passed (exit 0)" : `VERIFY FAILED (${exitText(run.post.exitCode)})`);
      sections.push(`## Verify (re-run by alloyd)\n$ ${run.post.command}  (${exitText(run.post.exitCode)})\n\n${capOutput(run.post.output)}`);
    }
  } else if (run.pre) {
    verifyExit = run.pre.exitCode;
    parts.push(`read-only · checks run before the review (${exitText(run.pre.exitCode)})`);
    sections.push(`## Verify (run by alloyd before the review)\n$ ${run.pre.command}  (${exitText(run.pre.exitCode)})\n\n${capOutput(run.pre.output)}`);
  } else {
    parts.push("read-only · no checks run");
  }
  if (run.noDiff) parts.push(run.noDiff);
  else if (!run.diffStat) parts.push("no files changed");
  else {
    const summary = run.diffStat.trim().split("\n").at(-1)?.trim() ?? "";
    parts.push(/ deletions?\(-\)/.test(summary) ? `${summary} ⚠` : summary);
    const caveat = run.background ? "\n(background dispatch: this may include the driver's own edits made meanwhile)" : "";
    sections.push(`## Files changed since launch\n${run.diffStat}${caveat}`);
  }
  return { header: `[alloyd check] ${parts.join(" · ")}`, details: sections.join("\n\n"), verifyExit, diffStat: run.diffStat };
}

// The re-run happens only after a successful vendor run: a crash, kill or
// overrun gets the diff and no verify.
async function check(
  prepared: PreparedDispatch,
  snapshot: string | undefined,
  run: { pre?: VerifyRun; succeeded: boolean; background?: boolean; onSpawn?: (pid: number) => void },
): Promise<Check | undefined> {
  const gate = prepared.gate;
  if (!gate) return undefined;
  let post: VerifyRun | undefined;
  if (gate.write && gate.verify && run.succeeded) post = { command: gate.verify, ...(await runVerify(gate.verify, prepared.cwd, { onSpawn: run.onSpawn })) };
  const now = snapshot ? snapshotTree(prepared.cwd) : undefined;
  let diffStat: string | undefined;
  let noDiff: string | undefined;
  if (!snapshot || !now) noDiff = "no diff (not a git repository, or the snapshot failed)";
  else if (now !== snapshot) {
    // Pinned against user config that narrows or breaks --stat output.
    const diff = git(prepared.cwd, ["-c", "diff.relative=false", "-c", "diff.algorithm=default", "diff", "--no-ext-diff", "--no-color", "--stat", snapshot, now]);
    if (diff.ok && diff.out) diffStat = diff.out;
    else noDiff = "the tree changed, but git diff failed";
  }
  return formatCheck(gate, { pre: run.pre, background: run.background, post, diffStat, noDiff });
}

export async function executeDispatch(
  prepared: PreparedDispatch,
  // onSpawn fires for the vendor and for each verify run, so a cancel always
  // has the live group; cancelled is checked between the two. messageCap raises
  // the output cap for the vendor's final message.
  opts: Pick<DispatchOptions, "exec"> & { jobId?: string; onSpawn?: (pid: number) => void; background?: boolean; cancelled?: () => boolean; messageCap?: number } = {},
): Promise<DispatchResult & { rawOutput?: string }> {
  const id = opts.jobId ?? newJobId();
  let pre: VerifyRun | undefined;
  let input = prepared.prompt;
  if (prepared.gate && !prepared.gate.write && prepared.gate.verify) {
    pre = { command: prepared.gate.verify, ...(await runVerify(prepared.gate.verify, prepared.cwd, { onSpawn: opts.onSpawn })) };
    input += `\n\n---\nTests were already run by alloyd; output below. Do not run commands that write.\n$ ${pre.command}  (${exitText(pre.exitCode)})\n${capOutput(pre.output)}`;
  }
  if (opts.cancelled?.()) return { ok: false, ...prepared, error: "cancelled before the vendor started", exitCode: 1 };
  // After the pre-run, so files the check itself writes aren't counted.
  // ponytail: sync git snapshot (add -A into a temp index); blocks the server
  // briefly on huge trees. Make it async if that ever shows up.
  const snapshot = prepared.gate ? snapshotTree(prepared.cwd) : undefined;
  try {
    const execution = await (opts.exec ?? defaultExec)(prepared.argv, {
      cwd: prepared.cwd,
      env: { ...process.env, ALLOYD_DISPATCH: "1" },
      timeout: DISPATCH_TIMEOUT_MS,
      route: prepared.route,
      reason: prepared.reason,
      input,
      onSpawn: opts.onSpawn,
    });
    const logFile = writeLog(id, execution.output);
    const result = resultFromExecution(prepared, execution, logFile, opts.messageCap);
    const checked = await check(prepared, snapshot, { pre, succeeded: result.ok && !opts.cancelled?.(), background: opts.background, onSpawn: opts.onSpawn });
    return { ...result, ...(checked ? { check: checked } : {}), rawOutput: execution.stdout ?? execution.output };
  } catch (error) {
    const raw = error instanceof Error && typeof (error as unknown as { output?: unknown }).output === "string"
      ? (error as unknown as { output: string }).output
      : undefined;
    const logFile = raw === undefined ? undefined : writeLog(id, raw);
    const checked = await check(prepared, snapshot, { pre, succeeded: false, background: opts.background });
    return {
      ok: false,
      ...prepared,
      ...(checked ? { check: checked } : {}),
      logFile,
      error: error instanceof Error ? error.message : String(error),
      output: raw === undefined ? undefined : capOutput(raw, logFile),
      rawOutput: raw,
      exitCode: 1,
    };
  }
}

export async function runDispatch(opts: DispatchOptions): Promise<DispatchResult> {
  const prepared = await prepareDispatch(opts);
  if ("ok" in prepared) return prepared;
  if (opts.dryRun) return { ok: true, ...prepared, exitCode: 0 };
  const { rawOutput: _raw, ...result } = await executeDispatch(prepared, opts);
  return result;
}
