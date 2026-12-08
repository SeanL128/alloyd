import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, globSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBrief, renderBrief } from "./brief.js";
import { buildGroundingPack } from "./grounding.js";
import { buildArgv, parseConfig, substitute } from "./config.js";
import { alloydHome, newJobId } from "./jobs.js";
import { selectRoute } from "./policy.js";
import { verifyVendor } from "./preflight.js";
import { probeVendor } from "./probe.js";
import { loadCodexModels, stalenessWarnings } from "./staleness.js";
import { isStale, parseClaudeUsage, parseCodexUsage } from "./usage.js";
const TTL_SECONDS = 10 * 60;
export const DISPATCH_TIMEOUT_MS = 30 * 60 * 1000;
const OUTPUT_CAP_BYTES = 6144;
const CLAUDE_FILE = process.env.ALLOYD_CLAUDE_FILE ?? join(homedir(), ".claude", "usage-status.json");
const CODEX_GLOB = process.env.ALLOYD_CODEX_GLOB ?? join(homedir(), ".codex", "sessions", "**", "rollout-*.jsonl");
function unknown(vendor) {
    return { vendor, windows: [], freshnessTs: 0, stale: true };
}
// Past the TTL, a reading still counts while its tightest window has not reset:
// a stale reading means that vendor's CLI has not run here since, so nothing on
// this machine has spent it. It is a lower bound (use from another device is
// not seen), which is why it is flagged `carried`.
export function carryForward(usage, now) {
    if (!usage.stale || usage.windows.length === 0)
        return usage;
    const resets = usage.windows.map((w) => w.resetsAt).filter((t) => t > 0);
    if (resets.length === 0 || now >= Math.min(...resets))
        return usage;
    return { ...usage, stale: false, carried: true };
}
function readClaude(now) {
    try {
        const usage = parseClaudeUsage(readFileSync(CLAUDE_FILE, "utf8"));
        if (usage.windows.length === 0 || isStale(usage.freshnessTs, now, TTL_SECONDS))
            usage.stale = true;
        return usage;
    }
    catch {
        return unknown("claude");
    }
}
function recentCodexRollouts() {
    return globSync(CODEX_GLOB)
        .map((path) => ({ path, mtime: statSync(path).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 3)
        .map(({ path }) => path);
}
function readCodexRollout(path) {
    const fd = openSync(path, "r");
    try {
        const size = fstatSync(fd).size;
        const offset = Math.max(0, size - 262144);
        const buffer = Buffer.alloc(size - offset);
        readSync(fd, buffer, 0, buffer.length, offset);
        const text = buffer.toString("utf8");
        // 256KB tail; raise if real rollout rate_limits lines ever fall outside it.
        if (offset === 0)
            return text;
        const firstNewline = text.indexOf("\n");
        return firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    }
    finally {
        closeSync(fd);
    }
}
function readCodex(now) {
    try {
        for (const path of recentCodexRollouts()) {
            const usage = parseCodexUsage(readCodexRollout(path));
            if (usage.windows.length === 0)
                continue;
            if (isStale(usage.freshnessTs, now, TTL_SECONDS))
                usage.stale = true;
            return usage;
        }
        return unknown("codex");
    }
    catch {
        return unknown("codex");
    }
}
export function readUsageNow(now = Date.now() / 1000) {
    return { claude: carryForward(readClaude(now), now), codex: carryForward(readCodex(now), now) };
}
// Probes only when a vendor has no usable reading at all (none, or its window
// reset since). A reading carried within its window is not worth a probe.
export async function readUsage(opts) {
    const now = Date.now() / 1000;
    const usage = readUsageNow(now);
    if (opts.probe && usage.codex.stale && verifyVendor("codex").ok) {
        const model = cheapModel(opts.config, "codex") ?? "gpt-6-luna";
        console.error(`probing codex with ${model} (no usable reading)…`);
        if (await probeVendor("codex", model))
            usage.codex = carryForward(readCodex(Date.now() / 1000), now);
    }
    return usage;
}
function cheapModel(config, vendor) {
    return config?.bands.find((band) => band.name === "cheap")?.models[vendor] ?? config?.bands.at(-1)?.models[vendor];
}
const SHIPPED_CONFIG = fileURLToPath(new URL("../config/default.json", import.meta.url));
// ALLOYD_CONFIG, else the personalized ~/.claude/alloyd/active.json, else the
// shipped default. An MCP server spawned without the shell profile used to miss
// ALLOYD_CONFIG and fail every personal role with "unknown role".
export function configPath() {
    if (process.env.ALLOYD_CONFIG)
        return process.env.ALLOYD_CONFIG;
    const active = join(alloydHome(), "active.json");
    return existsSync(active) ? active : SHIPPED_CONFIG;
}
export function loadConfig() {
    return parseConfig(readFileSync(configPath(), "utf8"));
}
export function driverFromEnv(env = process.env) {
    return env.ALLOYD_DRIVER === "claude" || env.ALLOYD_DRIVER === "codex" ? env.ALLOYD_DRIVER : undefined;
}
// No shell: argv straight to the vendor CLI, prompt on stdin. The child leads its
// own process group so an overrun kills the vendor and everything it started.
export function defaultExec(argv, options) {
    return new Promise((resolve, reject) => {
        const [cmd, ...args] = argv;
        if (!cmd) {
            reject(new Error("empty dispatch command"));
            return;
        }
        const child = spawn(cmd, args, { cwd: options.cwd, env: options.env, detached: true });
        if (child.pid)
            options.onSpawn?.(child.pid);
        child.stdin.on("error", () => {
            // The vendor may exit before reading stdin; the close handler reports it.
        });
        child.stdin.end(options.input);
        let stdout = "";
        let stderr = "";
        let settled = false;
        const output = () => `${stdout}${stderr}`;
        const fail = (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            error.output = output();
            reject(error);
        };
        const timer = setTimeout(() => {
            try {
                if (child.pid)
                    process.kill(-child.pid, "SIGTERM");
            }
            catch {
                child.kill();
            }
            fail(new Error(`dispatch timed out after ${options.timeout}ms`));
        }, options.timeout);
        child.stdout.on("data", (chunk) => {
            stdout += String(chunk);
        });
        child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
        });
        child.once("error", fail);
        child.once("close", (code) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve({ output: output(), stdout, exitCode: code ?? 1 });
        });
    });
}
export function formatRouteSummary(route, reason, extra = {}) {
    const folder = extra.cwd ? ` in ${extra.cwd}` : "";
    const warnings = (extra.warnings ?? []).map((warning) => `\n⚠ ${warning}`).join("");
    return "→ " + route.role + ": " + route.vendor + "/" + route.model + " (" + route.effort + ")" + folder + " — " + reason + warnings;
}
// Head + tail, so the report's start and its conclusion both survive. The full
// text stays in the log file whose path the caller prints.
export function capOutput(text, logFile, cap = OUTPUT_CAP_BYTES) {
    const bytes = Buffer.byteLength(text);
    if (bytes <= cap)
        return text;
    const buffer = Buffer.from(text);
    const half = Math.floor(cap / 2);
    const head = buffer.subarray(0, half).toString("utf8");
    const tail = buffer.subarray(bytes - half).toString("utf8");
    const pointer = logFile ? ` (full output: ${logFile})` : "";
    return `${head}\n\n… ${bytes - 2 * half} bytes omitted${pointer} …\n\n${tail}`;
}
export function writeLog(id, text) {
    try {
        const dir = join(alloydHome(), "logs");
        mkdirSync(dir, { recursive: true });
        const path = join(dir, `${id}.log`);
        writeFileSync(path, text);
        return path;
    }
    catch {
        return undefined;
    }
}
function codexEvents(text) {
    const events = [];
    for (const line of text.split("\n")) {
        if (!line.trim())
            continue;
        try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === "object")
                events.push(parsed);
        }
        catch {
            // One bad line must not throw away the rest of the stream.
        }
    }
    return events;
}
export function extractFinalMessage(vendor, text) {
    if (vendor === "claude") {
        try {
            const parsed = JSON.parse(text);
            return typeof parsed.result === "string" ? parsed.result : text;
        }
        catch {
            return text;
        }
    }
    let finalMessage;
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
export function extractFileChanges(text) {
    const paths = new Set();
    for (const event of codexEvents(text)) {
        if (event.type !== "item.completed" || event.item?.type !== "file_change")
            continue;
        for (const change of Array.isArray(event.item.changes) ? event.item.changes : []) {
            if (typeof change?.path === "string")
                paths.add(change.path);
        }
    }
    return [...paths];
}
// Shell commands can edit files that leave no file_change event (and, under
// workspace-write, outside the repo in /tmp or $TMPDIR, where no snapshot sees them).
export function countShellCommands(text) {
    return codexEvents(text).filter((event) => event.type === "item.completed" && event.item?.type === "command_execution").length;
}
export async function prepareDispatch(opts) {
    let route;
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
        const body = brief ? renderBrief(brief) : opts.prompt ?? "";
        const pack = buildGroundingPack(cwd);
        const prompt = pack ? `${body}\n\n${pack}` : body;
        const argv = buildArgv(config, route);
        return { route, reason, command: argv.join(" "), argv, prompt, cwd, warnings };
    }
    catch (error) {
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
function resultFromExecution(prepared, execution, logFile) {
    // Parse the clean stdout when the exec separates it; fall back to combined
    // output for execs that don't (extractFinalMessage tolerates non-JSON).
    const output = capOutput(extractFinalMessage(prepared.route.vendor, execution.stdout ?? execution.output), logFile);
    const base = { ...prepared, logFile, output };
    if (execution.exitCode !== 0) {
        return { ok: false, ...base, error: `dispatch command exited with code ${execution.exitCode}`, exitCode: execution.exitCode };
    }
    if (output.trim() === "") {
        // A SIGTERM-killed codex exec exits 0 with empty stdout; an empty final
        // message is never a useful success, so surface it as a failure.
        return { ok: false, ...base, error: "dispatch exited 0 but produced no final message (killed or crashed silently?)", exitCode: 1 };
    }
    return { ok: true, ...base, exitCode: 0 };
}
export async function executeDispatch(prepared, opts = {}) {
    const id = opts.jobId ?? newJobId();
    try {
        const execution = await (opts.exec ?? defaultExec)(prepared.argv, {
            cwd: prepared.cwd,
            env: { ...process.env, ALLOYD_DISPATCH: "1" },
            timeout: DISPATCH_TIMEOUT_MS,
            route: prepared.route,
            reason: prepared.reason,
            input: prepared.prompt,
            onSpawn: opts.onSpawn,
        });
        const logFile = writeLog(id, execution.output);
        return { ...resultFromExecution(prepared, execution, logFile), rawOutput: execution.stdout ?? execution.output };
    }
    catch (error) {
        const raw = error instanceof Error && typeof error.output === "string"
            ? error.output
            : undefined;
        const logFile = raw === undefined ? undefined : writeLog(id, raw);
        return {
            ok: false,
            ...prepared,
            logFile,
            error: error instanceof Error ? error.message : String(error),
            output: raw === undefined ? undefined : capOutput(raw, logFile),
            rawOutput: raw,
            exitCode: 1,
        };
    }
}
export async function runDispatch(opts) {
    const prepared = await prepareDispatch(opts);
    if ("ok" in prepared)
        return prepared;
    if (opts.dryRun)
        return { ok: true, ...prepared, exitCode: 0 };
    const { rawOutput: _raw, ...result } = await executeDispatch(prepared, opts);
    return result;
}
