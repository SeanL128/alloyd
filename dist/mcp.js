#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { settings } from "./config.js";
import { alloydHome, cancelJob, createJob, isCancelled, jobsDir, listJobs, newJobId, readJob, recordStart, releaseSlot, reserveSlot, statusJobs, sweepJobs, updateJob } from "./jobs.js";
import { capOutput, configPath, driverFromEnv, executeDispatch, extractFinalMessage, formatRouteSummary, loadConfig, prepareDispatch, readUsage, } from "./pipeline.js";
import { loadCodexModels, stalenessWarnings } from "./staleness.js";
import { suggestRole } from "./suggest.js";
import { chooseDriver } from "./usage.js";
function packageVersion() {
    try {
        return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "0.0.0";
    }
    catch {
        return "0.0.0";
    }
}
const server = new McpServer({ name: "alloyd", version: packageVersion() });
// Background results this server ran, kept for their capped output. Job records
// on disk are the shared truth across processes; this map only saves a log re-read.
const results = new Map();
// Background jobs this server started and is still waiting on: its exit cancels
// them, since their output comes back through this process's pipes.
const mine = new Set();
function text(body, isError = false) {
    return isError ? { isError: true, content: [{ type: "text", text: body }] } : { content: [{ type: "text", text: body }] };
}
// The check line goes right under the route so a failed verify can't hide
// below the delegate's report; its sections go after the report.
function withCheck(body, check) {
    if (!check)
        return `${body.head}${body.middle}${body.tail}`;
    return `${body.head}${check.header}\nThe report below is the delegate's own account: treat it as a lead.\n\n${body.middle}${check.details ? `\n\n${check.details}` : ""}${body.tail}`;
}
function formatDispatchResult(result, dryRun = false) {
    const summary = result.route ? `${formatRouteSummary(result.route, result.reason, { cwd: result.cwd, warnings: result.warnings })}\n` : "";
    if (result.keepInSession)
        return text(`${summary}${result.error ?? ""}`);
    const log = result.logFile ? `\n(full log: ${result.logFile})` : "";
    if (!result.ok || !result.route) {
        const output = result.output ? `${result.output}\n` : "";
        return text(withCheck({ head: summary, middle: `${output}${result.error ?? "dispatch failed"}`, tail: log }, result.check), true);
    }
    if (dryRun) {
        return text(JSON.stringify({ command: result.command, route: result.route, reason: result.reason, cwd: result.cwd, warnings: result.warnings }, null, 2));
    }
    return text(withCheck({ head: summary, middle: result.output ?? "", tail: log }, result.check));
}
function durationSeconds(record, now = Date.now()) {
    return Math.floor(((record.endedAt ?? now) - record.startedAt) / 1000);
}
function formatRecord(record) {
    const head = `${record.id} ${record.status} (${durationSeconds(record)}s, ${record.role} → ${record.vendor}/${record.model}, ${record.source})`;
    if (record.status === "starting" || record.status === "running")
        return text(head);
    const error = record.error ? `error: ${record.error}` : "";
    if (record.source === "agent") {
        return text([head, record.reportFile ? `report: ${record.reportFile}` : "", error].filter(Boolean).join("\n"), record.status !== "done");
    }
    let output = "";
    try {
        output = capOutput(extractFinalMessage(record.vendor, readFileSync(record.logFile, "utf8")), record.logFile);
    }
    catch {
        // No log: killed before any output, or swept.
    }
    const body = [output, error].filter(Boolean).join("\n");
    return text(withCheck({ head: `${head}\n`, middle: body, tail: `\n(full log: ${record.logFile})` }, record.check), record.status !== "done");
}
function directoryError(cwd) {
    if (cwd === undefined)
        return undefined;
    try {
        return statSync(cwd).isDirectory() ? undefined : `cwd is not a directory: ${cwd}`;
    }
    catch {
        return `cwd does not exist: ${cwd}`;
    }
}
server.registerTool("dispatch", {
    title: "Dispatch Alloyd Task",
    description: "Route a structured task brief to the selected subscription-authenticated vendor CLI. Keep the `files` list narrow — it is the subagent's grounding scope and the strongest lever on dispatch speed. Set background to poll with dispatch_result and stop with dispatch_cancel.",
    inputSchema: z.object({
        role: z.string(),
        brief: z.object({
            goal: z.string().describe("What the dispatched work unit must accomplish, self-contained."),
            files: z.array(z.string()).describe("The minimal set of files the task touches. The narrower this list, the faster the subagent grounds — name exact paths rather than leaving it broad. Empty only when the files genuinely cannot be known up front."),
            constraints: z.string().describe("Boundaries the work must respect — what not to change, style, invariants."),
            acceptance: z.string().describe("How to tell the work is done and correct."),
            verify: z.string().optional().describe("A shell command that checks the work, e.g. `npm test`. alloyd runs it itself in cwd: after the dispatch for writing roles, before it for read-only roles (the reviewer gets the output). Without it, a writing dispatch comes back marked UNVERIFIED."),
        }),
        cwd: z.string().optional().describe("Absolute folder the vendor runs in; pass the session's folder. Default: the server's working directory."),
        dry_run: z.boolean().optional(),
        background: z.boolean().optional(),
    }),
    annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
    },
}, async ({ role, brief, cwd, dry_run, background }, extra) => {
    const badCwd = directoryError(cwd);
    if (badCwd)
        return text(badCwd, true);
    const prepared = await prepareDispatch({ role, brief, cwd });
    if ("ok" in prepared)
        return formatDispatchResult(prepared);
    if (dry_run)
        return formatDispatchResult({ ok: true, ...prepared, exitCode: 0 }, true);
    if (background) {
        const id = newJobId();
        // Best effort: a slot keeps intercepted launches from racing past the cap.
        // An explicit dispatch runs without one when all are taken (it still counts
        // as a running Codex record).
        let config;
        try {
            config = loadConfig();
        }
        catch {
            // prepareDispatch loaded it a moment ago; no cap then.
        }
        if (prepared.route.vendor === "codex" && config) {
            try {
                reserveSlot(id, settings(config).maxCodexJobs);
            }
            catch {
                // The lock stayed busy: run without a slot.
            }
        }
        createJob({
            id,
            source: "mcp",
            role,
            vendor: prepared.route.vendor,
            model: prepared.route.model,
            effort: prepared.route.effort,
            status: "starting",
            startedAt: Date.now(),
            cwd: prepared.cwd,
            logFile: join(alloydHome(), "logs", `${id}.log`), // executeDispatch's writeLog path for this id
        });
        mine.add(id);
        const onSpawn = (pid) => {
            try {
                updateJob(id, { pid, pidStart: recordStart(pid), status: "running" });
            }
            catch {
                // An unrecorded pid only costs cancel; the run goes on.
            }
            // Checked after the write: a cancel that found no live pid (it landed
            // before this spawn) left its marker, so this group is stopped here.
            if (isCancelled(id)) {
                try {
                    process.kill(-pid, "SIGTERM");
                }
                catch {
                    // Already gone.
                }
            }
        };
        const cancelled = () => isCancelled(id) || readJob(id)?.status === "cancelled";
        void executeDispatch(prepared, { jobId: id, onSpawn, background: true, cancelled }).then((result) => {
            results.set(id, result);
            mine.delete(id);
            releaseSlot(id); // before the terminal write: see runAgentJob
            try {
                // Cancel wins inside writeJob; "lost" is overwritten (another process
                // may have reconciled it in the gap after the child exited). Already
                // cancelled: the cancel's time and reason stay, only the check is added.
                const check = result.check ? { check: { header: result.check.header, details: result.check.details } } : {};
                updateJob(id, cancelled() ? check : { status: result.ok ? "done" : "failed", endedAt: Date.now(), error: result.ok ? undefined : result.error, ...check });
            }
            catch {
                // A record write failure must not crash the server.
            }
        }).catch((error) => {
            // An unhandled rejection would end the server with the slot held.
            mine.delete(id);
            try {
                releaseSlot(id);
                if (!cancelled())
                    updateJob(id, { status: "failed", endedAt: Date.now(), error: error instanceof Error ? error.message : String(error) });
            }
            catch {
                // Nothing more to do.
            }
        });
        const summary = formatRouteSummary(prepared.route, prepared.reason, { cwd: prepared.cwd, warnings: prepared.warnings });
        return text(`${summary}\njob: ${id} (background)`);
    }
    const startedAt = Date.now();
    const progressToken = extra._meta?.progressToken;
    const heartbeat = progressToken === undefined ? undefined : setInterval(() => {
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        void (async () => {
            try {
                await extra.sendNotification({
                    method: "notifications/progress",
                    params: {
                        progressToken,
                        progress: elapsed,
                        message: `${role} → ${prepared.route.vendor}/${prepared.route.model} running ${elapsed}s`,
                    },
                });
            }
            catch {
                // Progress is best-effort.
            }
        })();
    }, 10_000);
    try {
        return formatDispatchResult(await executeDispatch(prepared));
    }
    finally {
        if (heartbeat)
            clearInterval(heartbeat);
    }
});
server.registerTool("dispatch_result", {
    title: "Alloyd Dispatch Result",
    description: "Poll a background dispatch or an intercepted agent job by id.",
    inputSchema: z.object({ job_id: z.string() }),
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
}, async ({ job_id }) => {
    const record = listJobs().find((job) => job.id === job_id);
    if (!record)
        return text(`unknown job: ${job_id}`, true);
    const result = results.get(job_id);
    if (result && record.status !== "cancelled")
        return formatDispatchResult(result);
    return formatRecord(record);
});
server.registerTool("dispatch_cancel", {
    title: "Cancel Alloyd Job",
    description: "Stop a running background dispatch or agent job; kills its whole process group.",
    inputSchema: z.object({ job_id: z.string() }),
    annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
    },
}, async ({ job_id }) => {
    const record = cancelJob(job_id);
    return record ? text(`${record.id} ${record.status}`) : text(`unknown job: ${job_id}`, true);
});
server.registerTool("status", {
    title: "Alloyd Status",
    description: "Both vendors' usage, the driver verdict, the config file in use, staleness warnings, and running, unresolved and recent jobs with their log and report paths.",
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
}, async () => {
    // Still answers when the config fails to load: naming the file is how that gets debugged.
    let config;
    let configError;
    try {
        config = loadConfig();
    }
    catch (error) {
        configError = error instanceof Error ? error.message : String(error);
    }
    const { claude, codex } = await readUsage({ probe: true, config });
    const warnings = config ? stalenessWarnings(config, await loadCodexModels()) : [];
    const { listed, omitted } = statusJobs(listJobs());
    const jobs = listed.map((job) => ({
        id: job.id,
        source: job.source,
        role: job.role,
        route: `${job.vendor}/${job.model}`,
        status: job.status,
        durationSeconds: durationSeconds(job),
        cwd: job.cwd,
        logFile: job.logFile,
        reportFile: job.reportFile,
    }));
    return text(JSON.stringify({
        version: packageVersion(),
        config: configPath(),
        configError,
        driver: driverFromEnv() ?? null,
        verdict: chooseDriver(claude, codex),
        claude,
        codex,
        warnings,
        jobs,
        omittedJobs: omitted ? `${omitted} older finished jobs not listed; records in ${jobsDir()}` : undefined,
    }, null, 2));
});
server.registerTool("suggest_role", {
    title: "Suggest Alloyd Role",
    description: "Suggest a configured role for a task using keyword classification.",
    inputSchema: z.object({
        task_text: z.string(),
    }),
    annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
    },
}, async ({ task_text }) => text(JSON.stringify(suggestRole(loadConfig(), task_text), null, 2)));
// The client closing stdin, or a signal: stop this server's background jobs
// and say why in their records, rather than leave a vendor writing to a dead pipe.
function shutdown() {
    for (const id of mine) {
        try {
            // The slot is left to be reclaimed: waiting on its lock here could use up
            // the few seconds before the client kills this server.
            const before = readJob(id);
            if (before && (before.status === "starting" || before.status === "running") && cancelJob(id)?.status === "cancelled") {
                updateJob(id, { error: "the alloyd MCP server exited before the job finished" });
            }
        }
        catch {
            // Exiting anyway.
        }
    }
    mine.clear();
}
async function main() {
    try {
        sweepJobs();
    }
    catch {
        // A bad jobs folder must not stop the server booting.
    }
    process.stdin.on("end", shutdown);
    process.on("exit", shutdown);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        process.on(signal, () => {
            shutdown();
            process.exit(0);
        });
    }
    await server.connect(new StdioServerTransport());
}
main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
