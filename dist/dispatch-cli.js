#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { formatRouteSummary, runDispatch } from "./pipeline.js";
const USAGE = `usage: node src/dispatch-cli.ts <role> --brief <path.json> [--cwd <dir>] [--dry-run] [--no-probe]
       node src/dispatch-cli.ts agent [--dry-run]   (AgentCall JSON on stdin; prints JSON)
       node src/dispatch-cli.ts run-agent <job-id>  (internal: the detached job runner)
       node src/dispatch-cli.ts usage [--probe]     (JSON usage; --probe asks Codex when it has no reading)
       node src/dispatch-cli.ts jobs --session <id> (JSON: this session's undelivered finished agent jobs)
       node src/dispatch-cli.ts session-jobs <id>   (JSON: every agent job of this session, for $.alloyd.jobs())
       node src/dispatch-cli.ts delivered <job-id>  (claims delivery: {claimed} is false if already taken)
       node src/dispatch-cli.ts cancel <job-id>     (the hook gave up on a launch: stop it, no notice)`;
function fail(message) {
    console.error(message);
    process.exit(1);
}
const args = process.argv.slice(2);
if (args[0] === "agent") {
    const { launchAgentJob } = await import("./agent-job.js");
    let call;
    try {
        call = JSON.parse(readFileSync(0, "utf8"));
    }
    catch (error) {
        fail(`agent: stdin must be AgentCall JSON (${error instanceof Error ? error.message : String(error)})`);
    }
    const c = call;
    if (typeof c.subagentType !== "string" || typeof c.prompt !== "string" || typeof c.cwd !== "string") {
        fail("agent: AgentCall needs subagentType, prompt and cwd strings");
    }
    console.log(JSON.stringify(launchAgentJob(c, { dryRun: args.includes("--dry-run") })));
}
else if (args[0] === "run-agent") {
    const { runAgentJob } = await import("./agent-job.js");
    if (!args[1])
        fail(USAGE);
    await runAgentJob(args[1]);
}
else if (args[0] === "usage") {
    const { readUsage, loadConfig } = await import("./pipeline.js");
    let config;
    try {
        config = loadConfig();
    }
    catch {
        // The probe falls back to its default model.
    }
    console.log(JSON.stringify(await readUsage({ probe: args.includes("--probe"), config })));
}
else if (args[0] === "jobs") {
    const { deliverableJobs } = await import("./agent-job.js");
    const index = args.indexOf("--session");
    const session = index === -1 ? undefined : args[index + 1];
    if (!session)
        fail(USAGE);
    console.log(JSON.stringify(deliverableJobs(session)));
}
else if (args[0] === "session-jobs") {
    const { sessionJobs } = await import("./agent-job.js");
    if (!args[1])
        fail(USAGE);
    console.log(JSON.stringify(sessionJobs(args[1])));
}
else if (args[0] === "delivered") {
    const { claimDelivery, readJob } = await import("./jobs.js");
    if (!args[1])
        fail(USAGE);
    if (!readJob(args[1]))
        fail(`no job ${args[1]}`);
    console.log(JSON.stringify({ claimed: claimDelivery(args[1]) }));
}
else if (args[0] === "cancel") {
    const { cancelJob, claimDelivery, readJob } = await import("./jobs.js");
    if (!args[1])
        fail(USAGE);
    const before = readJob(args[1]);
    const record = cancelJob(args[1]);
    // The call it belonged to is over: claim delivery so no notice follows,
    // unless the job had already finished (its edits deserve their notice).
    if (record && (!before || before.status === "starting" || before.status === "running"))
        claimDelivery(args[1]);
    console.log(JSON.stringify({ status: record?.status ?? null }));
}
else {
    const role = args[0];
    const briefIndex = args.indexOf("--brief");
    const briefPath = briefIndex === -1 ? undefined : args[briefIndex + 1];
    const cwdIndex = args.indexOf("--cwd");
    const cwd = cwdIndex === -1 ? undefined : args[cwdIndex + 1];
    const knownIndexes = new Set([0, briefIndex, briefIndex + 1]);
    if (cwdIndex !== -1) {
        knownIndexes.add(cwdIndex);
        knownIndexes.add(cwdIndex + 1);
    }
    for (const flag of ["--dry-run", "--no-probe"]) {
        const index = args.indexOf(flag);
        if (index !== -1)
            knownIndexes.add(index);
    }
    if (!role || role.startsWith("--") || !briefPath || briefPath.startsWith("--") || (cwdIndex !== -1 && (!cwd || cwd.startsWith("--"))) || args.some((_, index) => !knownIndexes.has(index))) {
        fail(USAGE);
    }
    let brief;
    try {
        brief = JSON.parse(readFileSync(briefPath, "utf8"));
    }
    catch (error) {
        fail(error instanceof Error ? error.message : String(error));
    }
    const dryRun = args.includes("--dry-run");
    const result = await runDispatch({ role, brief, dryRun, cwd, probe: !args.includes("--no-probe") });
    if (result.route)
        console.log(formatRouteSummary(result.route, result.reason, { cwd: result.cwd, warnings: result.warnings }));
    if (dryRun && result.ok)
        console.log(result.command);
    if (result.check)
        console.log(result.check.header);
    if (result.output)
        process.stdout.write(result.output);
    if (result.check?.details)
        console.log(`\n\n${result.check.details}`);
    if (result.logFile)
        console.log(`\n(full log: ${result.logFile})`);
    if (!result.ok)
        console.error(result.error ?? "dispatch failed");
    process.exitCode = result.ok ? 0 : result.exitCode ?? 1;
}
