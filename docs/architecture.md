# Architecture

## System Overview

Alloy'd is an always-on router primitive that lets one workload draw from two
separate AI *subscriptions* — Claude (via Claude Code) and ChatGPT (via Codex) —
so neither platform's usage meter maxes out. It is **load-balancing, not
cost-cutting**: the only quantity minimized is the peak fraction of any single
platform's usage limit consumed. Total compute may rise slightly by design.

Hard constraint: both sides run on **subscription auth**, never API keys. API-key
auth bypasses the subscription meter and defeats the entire purpose — it is an
unsupported mode the router actively refuses (see Failure Modes).

## High-Level Architecture

The router is a **primitive** split by a hard line into two components:

- **Role suggester** — optional, non-deterministic front-end. Accepts raw task
  text, suggests a role (classification only). May use a model or heuristics.
  Makes no routing decision. Skippable by passing an explicit role.
- **Routing core** — pure, deterministic. Given a work-unit labeled with a role,
  resolves `role → (vendor, model, effort, dispatch-command)` against user config
  + live usage, then returns or executes the dispatch. Table lookup plus a usage
  check. Knows nothing about planning/building/reviewing. Unit-testable.

The purity/testability claim applies to the **core only**.

### Surfaces (four, over one core)

| Surface | What it is | Ships |
|---------|-----------|-------|
| Agent interception | Claude Code hooks module (`hooks/intercept.tsx`): `grunt`/`reviewer` subagent calls go to Codex while it is under 80% of its limits; a grunt also needs Codex to have more headroom than Claude | primary on Claude Code |
| MCP server | Dispatch tool both Claude Code and Codex register | explicit work-unit surface; primary on Codex |
| Session-level router | Reads both meters, answers "which CLI drives this session?" (`alloyd status`, MCP `status`) | core surface |
| CLI wrapper | Thin wrapper over the same core for manual/scripted use | alongside MCP |

Interception is the primary affordance on Claude Code because it needs no
change in habit: the model delegates to its usual subagents and alloyd decides
the vendor. The MCP tool stays the explicit path (a `builder` brief, or any
dispatch from a Codex-driven session).

### Agent interception (Claude Code)

`hooks/intercept.tsx` is the plugin's one hooks module (it also carries the
usage writer). A main-loop `tool.call` on the Agent tool whose `subagent_type`
is in the config's `intercept` map (default `grunt→grunt`, `reviewer→reviewer`)
runs `dist/dispatch-cli.js agent`, which makes every refusing decision before
anything launches: route against live usage, `prefer: "other"`, the driver
guard, the Codex preflight, the `Verify:` line (required for grunt), the
`maxCodexJobs` cap, a tree snapshot, and an optional worktree when the call asks
for `isolation: "worktree"`. A refusal returns `next(e)`: the Claude subagent
runs as usual, with a context note naming the reason.

A launch returns `status: "async_launched"` (agent id `alloyd-<job>`) without
calling `next`, and a detached runner does the work: the agent definition's body
is prepended to the brief, Codex runs (read-only sandbox for `write: false`
roles), alloyd re-runs the Verify command itself, attributes edits from Codex's
`file_change` events (whole-tree diff with a warning when it reports none), and
writes a plain-text report. A watcher on `$.clock` polls this session's job
records and delivers each finished job as a notice built only from alloyd's own
strings (ids, route, exit code, counts, the report path), so no Codex-authored
text enters a user turn; Claude reads the report as a tool result. A Codex
failure that reported no edits (from a writing role, also no shell command,
finished or cut off, and an unchanged tree) re-runs the call on Claude via `$.agent.spawn`,
unless the Claude meter is unknown or at `holdPercent`; a failure that left
edits is reported with the diff and never re-run.

Jobs are records in `~/.claude/alloyd/jobs/<id>.json` (written temp+rename,
delivery claimed by exclusive create, so a reload or a second process never
delivers twice). Each stored pid carries its process start time, so a recycled
pid is never taken for a job or signalled. The runner is detached in its own
process group and survives a module reload; `session.start` re-arms the
watcher, and `turn.complete` re-arms one that stopped (a refused `clock.every`
period ends it). The hook picks the job id, so a launch it gives up on (Esc, or
the launcher failing) is cancelled. `dispatch_cancel` kills the group. The MCP
server cancels its own background jobs when it exits. At start it sweeps:
records older than 24 h move to `history/` with their specs, and their worktrees
go when clean. A worktree with edits or gitignored files stays, with its record
and files where they are; a branch with unmerged commits stays too. The move is
a rename, so when several servers sweep at once only one archives a job. Nothing
live reads `history/`, so a resumed session can't deliver or re-run an archived
job. A job kept in `jobs/` with its worktree can still deliver its notice, but no
job more than a day old is re-run.
History and reports are kept 30 days, raw logs 7.

The module also draws a Codex badge on routed Agent rows (`ui.render ToolUse`)
and a Codex meter row above the prompt (`ui.render AbovePrompt`, from a
`$.state` value the watcher refreshes; drawing never waits on the CLI), and
exposes `$.alloyd { usage, wouldRoute, jobs }` (contract `types/index.d.ts`) so a mod
above it, such as modboard, can read both meters, let its usage hold pass the
calls alloyd will send to Codex, and list this session's routed jobs. Callers must treat `$.alloyd` as optional.

### Data flow (work-unit dispatch)

```
task text ──▶ [role suggester] ──▶ role ──▶ [routing core]
                                              │  reads user config (role→tier map)
                                              │  reads live usage (both meters)
                                              ▼
                              (vendor, model, effort, dispatch-command)
                                              │
                                              ▼
                         claude -p  /  codex exec   (real user environment)
```

Dispatched work starts **cold** (no conversation context), so the driver must
write a self-contained **task brief** (goal, files, constraints, acceptance
criteria) as the dispatch prompt. The router passes the brief verbatim on the
child's stdin; templates are split into argv and run without a shell, and
templates with quotes or shell syntax are refused.

**Driver guard.** Each registration names its driver (`ALLOYD_DRIVER=claude`
in the plugin's `.mcp.json`, `codex` in Codex's `config.toml`). A role with
`prefer: "other"` resolves to the non-driving vendor, and a route that lands on
the driver returns "keep this in-session" instead of spawning a copy of itself.

**Output and cleanup.** Every returned output is capped (6 KB head + tail, the
omitted size stated), because it lands in the driver's context. A subagent
report is a file read on demand, so it keeps up to 32 KB of the delegate's final
message; verify output and a raw stream stay at 6 KB. The full log is written to
`~/.claude/alloyd/logs/<id>.log`. A dispatch can take an optional `cwd`, echoed
in the route line. The child runs in its own process group, so a timeout kills
the whole tree. Status and the route line warn when a band's Codex model is
missing or legacy in `codex debug models` (cached 24 h) or the config's
`calibrated` date is over 90 days old.

**Checking the result.** A brief may carry `verify`, a shell command. For a
writing role, `executeDispatch` snapshots the git tree before the run, re-runs
`verify` after it (async, its own process group, 10-min cap) and diffs the
tree against the snapshot; a read-only role gets the `verify` output in its
prompt instead. The result leads with one `[alloyd check]` line (verify exit,
diff summary, deletions flagged), so a failed check cannot hide under the
delegate's report. A dispatch that dies before exiting gets the diff but no
re-run. Agent jobs (interception) pass a rendered prompt, not a brief, and keep
their own checks.

**Grounding the cold subagent.** Two levers cut how much a cold dispatch must
explore before it can work. (1) The rendered brief instructs the subagent to
read *only* the listed `files` and not re-explore, so a narrow `files` list is
the strongest lever on dispatch latency. (2) The pipeline appends a capped
`## Repository map` (`git ls-files`, ≤150 paths / ≤8 KB) built by
`src/grounding.ts`, giving exact paths without exploration — it complements the
`CLAUDE.md`/`AGENTS.md` code map each CLI already auto-loads (prose → exact
paths). Set `ALLOYD_NO_GROUNDING=1` to disable the map.

**Async execution + clean output.** `runDispatch` is async: it splits into
`prepareDispatch` (read usage, probing only without a usable reading →
preflight → select → build argv) and `executeDispatch` (streams the child via `spawn`, never blocking the event loop
for the 30-min dispatch window). The dispatch templates request structured
output (`claude -p --output-format json`, `codex exec --json`); the pipeline
parses the child's **stdout** into a clean final message
(`extractFinalMessage`), falling back to raw text, so a dispatch returns a
subagent-style conclusion rather than a terminal blob. The MCP `dispatch` tool
takes `background: true` to return a job id immediately and poll it with
`dispatch_result` (or stop it with `dispatch_cancel`) — the lever for fanning
out independent dispatches without serially waiting on each. Background jobs
are the same job records the interception uses, so `status` lists both (every
job that still needs attention, the 5 newest finished, and a count of the rest).

### Live usage awareness

- **Claude side:** Claude Code reports first-party rate limits (5-hour and
  7-day `used_percentage` + reset timestamps). Two writers keep
  `~/.claude/usage-status.json` current with the same merge rules: the plugin's
  usage writer (`hooks/usage-writer.ts`, on `session.measure`, in every
  session including the desktop and web apps) and the CLI statusline hook
  below. The router reads that file.
- **ChatGPT/Codex side (Codex CLI 0.144.1+):** session rollout
  logs `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` carry first-party
  `rate_limits` (`primary.used_percent`, `window_minutes`, `resets_at`,
  `plan_type`). Router takes the newest reading in the 20 most recently
  changed files, skipping readings with no numbers (a refused turn ends with one).
- **Running jobs:** a meter shows only what is already spent, so interception adds
  10 points to Codex's 5-hour reading per running Codex job (44 non-overlapping runs
  measured 4-16, median 7) in the 80% check and the grunt comparison. The weekly
  reading is used as is. Launches that race are held to the same limit by the slot
  lock. Not counted: a foreground `dispatch` (it has no job record), and Codex runs
  outside alloyd or on another machine. A background `dispatch` started while every
  slot is taken has a record but no slot, so only the first check sees it. Explicit
  `dispatch` routing does not add the points.
- **Codex refusal:** a turn refused with `usage_limit_exceeded` later than that
  reading counts as 100% until the time in Codex's message, else the next known
  reset within 5 hours, else for an hour. A newer reading ends it early. A limit on
  one model is ignored.
- **Staleness rule:** an old reading still counts until its tightest window
  resets (usage only rises within a window, so it is a lower bound), flagged
  `carried`; the writers write only on change, so a quiet session leaves an old
  timestamp on a current reading. A Codex window past its reset reads as 0%
  until Codex runs again; Codex use on another machine is not seen until
  Codex refuses a run here. A Claude reading whose window has
  reset is unknown. **Codex unknown (no reading at all) → probe** (a no-op
  `codex exec` on the cheap band, async, rewrites its rollout log), then re-read.
  The interception watcher also probes every 10 min while Codex has no reading.
  **Claude unknown → static policy.** A failed probe means usage is unknown and the router uses static
  policy.

The router is **symmetric from day one**: either CLI can drive; a Codex-driven
session reads Claude's headroom (a plain file) and routes work *to* Claude, and
vice versa.

### Statusline cache hook (built)

`alloyd setup` registers `scripts/claude-statusline.mjs` as the Claude Code
statusline command (backing up `settings.json` first). A pre-existing
statusline is wrapped, not replaced: its command is passed base64-encoded via
`--wrap`, it keeps rendering exactly as before, and alloyd only caches the
usage payload in front of it. An unrecognized `statusLine` shape is left
untouched and the Claude side degrades to static policy.

The cache write is additive and monotone: unknown top-level keys and windows
missing from the incoming payload survive the rewrite, and within one reset
window (same `resets_at`) only a higher `used_percentage` wins — a payload
with an older `resets_at` is a stale previous-window render (an idle Claude
Code window re-rendering hours-old data) and is ignored. The merge baseline
is snapshotted before any wrapped statusline runs, since wrapped scripts may
write the same cache file.

The hook fails soft: malformed input or a cache-write error leaves Claude Code's
statusline running and preserves the prior cache.

### Configuration model

Nothing is baked into code. Three user-editable dimensions:

- **Roles** — the model classifies work into whatever labels the config defines.
  Starting set (planner / builder / reviewer) is a docs suggestion, not hardcoded.
- **Tiers** — `role → (vendor, model, effort)` per vendor. The tested starting
  map **ships as the default config file** the installer lays down.
- **Effort** — first-class dimension (reasoning-effort level, e.g.
  `model_reasoning_effort=high/medium`). Trades quality against meter-burn like
  tier does.

Cross-vendor equivalence bands (the shipped `config/default.json` defaults,
derived from published benchmark results):

| Band | Claude | ChatGPT |
|------|--------|---------|
| Value/mid | Sonnet 5.6 | GPT-6.2 Sol |
| Light | Sonnet 5.6 | GPT-6.1 Terra |
| Frontier | Opus 5.6 | GPT-6.2 Sol |
| Cheap | Haiku 5.5 | GPT-6 Luna |

Listed in config order, because `substitute()` takes the first matching band. Sonnet
and Sol fail over to each other, Terra fails over to Sonnet, and Opus to Sol. GPT-6.3
Astra scores closer to Opus but is left out on cost.

A role tier may also set `write: false` (Codex `--sandbox read-only`, Claude
`--permission-mode plan`) and `prefer: "other"`. Top-level settings:
`intercept` (subagent type → role), `holdPercent` (95), `maxCodexJobs` (3),
`calibrated` (ISO date). The config file is `ALLOYD_CONFIG`, else
`~/.claude/alloyd/active.json`, else the shipped default; `status` names which.

Bands may now be **one-sided** (`Band.models` is `Partial<Record<Vendor,string>>`):
a band with a model on only one vendor is legal, `substitute()` refuses across to a
missing peer with a clear error, and `selectRoute` degrades that no-peer case to
stay-with-warn rather than a failed dispatch.

### System boundaries

- **Internal:** the routing core, config resolution, usage parsing, dispatch.
- **External integration points:** Claude Code CLI (`claude -p`), Codex CLI
  (`codex exec`), `~/.claude/usage-status.json`, `~/.codex/sessions/**`, the two
  CLIs' instruction files (CLAUDE.md / AGENTS.md), and the Claude enforcement hook.
- Dispatched work runs in the **user's real environment**, so their own
  skills/AGENTS.md load automatically — the router does not sandbox them away.

## Key Architectural Decisions

### Router is a pure primitive, not a workflow
- **What:** Ships **zero workflow skills**. Both CLIs are made *ambiently aware*
  of the router via instructions + (Claude-side) an enforcement hook.
- **Why:** A vetted workflow skill also relies on the model reading markdown, so
  it is no more deterministic than the ambient instruction — both get
  deterministic routing only once the router is invoked. Ambient ships nothing to
  vet, works with any workflow, needs no maintenance as workflows change.
- **Tradeoff:** The model classifies the role on the fly instead of a skill
  pre-labeling it — mitigated by the router accepting task text and suggesting a
  role.

### Explicit dispatch reports alloyd's own check (0.3.0)
- **What:** The `dispatch` brief takes an optional `verify` command. alloyd
  runs it and diffs the tree; the result opens with that check, ahead of the
  delegate's report. No `verify` still runs, flagged UNVERIFIED. A failed
  verify is reported, not turned into a failed dispatch.
- **Why:** The delegate's report is its own claim. A delegate can pass its
  stated checks while deleting tests it was never shown; an executed check and
  a diff with deletions flagged are what the driver can trust without reading
  the work back. Refusing a brief with no `verify` would block work with no
  runnable check (docs, config), so the flag is the cost instead.

### Delegate as usual; the Verify line is the opt-in (0.2.0)
- **What:** The ambient rule no longer asks the model to pick a lane. It
  delegates to its usual subagents; alloyd routes `grunt` and `reviewer` calls.
  A grunt brief is Codex-eligible only with a `Verify: <command>` line, which
  alloyd re-runs itself. Codex reports are leads to check. Explicit `dispatch`
  stays for briefs the model chooses to send, and never targets the driver.
- **Why:** The 0.1.x dispatch-vs-keep rule relied on the model choosing
  dispatch, and it rarely did; delegation to a subagent is already the habit.
  The Verify line keeps the brief-is-lossy concern honest: only work with an
  executable acceptance check crosses vendors, and the result is checked by a
  command, not by the delegate's own claim.
- **Tradeoff:** Spread now depends on how often briefs carry a Verify line, and
  the hook adds a node launch to every mapped Agent call. Explore and other
  subagent types stay on Claude.

### MCP server as the primary surface
- **What:** One MCP server both vendors register; CLI wrapper is secondary.
- **Why:** A tool in the model's toolbox is a stronger, more reliable affordance
  than "shell out to this script" prose. One implementation serves both vendors
  symmetrically.
- **Tradeoff:** Cross-vendor install is inherently two-part (plugin + scripted
  Codex setup), though both parts register the same server.

### Swappable policy layer (static floor, dynamic upside)
- **What:** Static role-split works with **no live usage at all**; usage-aware
  routing is an upgrade to one isolated component.
- **Why:** De-risks the whole project against usage-readability risk — even
  if a log format changes, the router degrades to static policy, not failure.
- **Tradeoff:** Static policy can't respond to real-time headroom; accepted as
  the safe floor.

### Subscription auth only
- **What:** Both sides must use subscription auth; API-key auth is refused.
- **Why:** API keys bypass the subscription meter — the exact thing being
  load-balanced. Supporting them would defeat the goal.
- **Tradeoff:** No unattended/CI-style headless auth path; accepted.

## Distribution

Claude Code distribution is a marketplace plugin (GitHub or local path): add
the marketplace, install `alloyd`, then register the statusline cache hook
described above. The plugin's `.mcp.json` launches `dist/mcp.bundle.js`, an
esbuild-bundled dependency-free copy of the MCP server, because a marketplace
clone has no `node_modules`; regenerate it with `npm run bundle` when server
code changes and bump the plugin version, since installed copies are cached by
version.
The plugin registers the `dispatch` MCP tool and its Bash PreToolUse enforcement
hook; `plugin-assets/CLAUDE-snippet.md` is the ambient-rule copy-paste for a
user's CLAUDE.md. Publishing the marketplace is deliberately manual and is not
performed by this repository or its install steps.

Codex remains a separate, scripted setup (`node scripts/setup-codex.mjs`): AGENTS.md
snippet, MCP server registration in `config.toml`, the symmetric enforcement hook
written to `~/.codex/hooks.json` (nested `hooks.PreToolUse` — Codex's real schema,
gated by Codex's per-hook trust prompt the setup instructs the user to approve), and
the `config-setup` skill copied to `~/.codex/skills/`. All idempotent with
`.bak.<ts>` backups. Both vendor surfaces point to the same stdio server, and
dispatched work continues to run in the user's real environment.

## Defaults + config-setup

- **Defaults come from published benchmarks.** Bands and effort defaults in
  `config/default.json` are set from published benchmark results (dataset and
  derivation in `docs/calibration/benchmark-data.md`), which consumes no
  provider capacity. Any future empirical benchmarking should use official APIs
  under metered commercial terms (see `COMPLIANCE.md`).
- **config-setup skill** (`skills/config-setup/SKILL.md`, cross-vendor) — walks a
  model through personalizing `{roles, bands, dispatch}` as points on the
  benchmark-derived band ladder, for first-time setup and new-model releases.
  Three load-bearing safety rules: opt-in before reading any history, approval
  before write, `parseConfig` validation before save.

## What's Intentionally Absent

- **Third vendors (Ollama / OpenRouter / harness generalization)**
  Explicit non-goal; two vendors only.
- **Cost / quality-vs-baseline benchmark apparatus** Explicitly
  dropped; the router does not try to beat a single-model baseline on price.
- **Bundled workflow skills** Core design choice; the router
  is ambient.
- **Mandatory planning/approval ceremony around dispatches** Cut;
  may return later as an *optional* quality mode, but nothing depends on it.
- **Fable in the shipped default bands** Fable 5.2 scores below Opus 5.6 at
  medium and high effort and costs 3-5x more per task (see the 2026-12-27
  recalibration in `docs/calibration/benchmark-data.md`). It is also included
  only on Max and higher plans; Pro pays for it with usage credits.
  (Mythos 5 still excluded —
  gated/invite-only.)
- **Heuristic inline-work detection** The enforcement hook can only
  intercept the dispatch path; inline leakage is accepted and mitigated only by
  ambient instructions. No detection machinery is planned.

## Known Gaps / Failure Modes

- **Inline leakage** — the dominant meter burn when it happens. The hook cannot
  stop the driver doing substantial work inline (no dispatch to intercept).
  Accepted; mitigated only by ambient instructions on both vendors.
- **Codex enforcement** — Codex 0.144.1's stable
  `PreToolUse` blocking hook, so hard-enforcement is symmetric; `setup-codex.mjs`
  writes the shared enforce hook into `~/.codex/hooks.json` under the **nested**
  `hooks.PreToolUse` key (Codex's real schema, confirmed against the Codex docs +
  binary), merge-not-clobber, gated by Codex's per-hook trust prompt the user
  approves once.
- **Effort calibration** — a non-blocker; defaults come from published
  benchmarks (`docs/calibration/benchmark-data.md`) and are user-editable.
- **Undocumented log formats** — Codex rollout-log parsing (and the Claude
  statusline shape) could break on a vendor update. Mitigated by fail-soft to
  static policy.
- **Pre-dispatch verification** — before dispatching, the router verifies the
  target CLI exists and is on subscription auth; if missing, auth expired, or it
  would silently fall back to API-key billing, the router **refuses with a clear
  error** rather than dispatching.
- **Both platforms hot** — route to whichever meter has more remaining headroom
  and emit a warning; never silently stall.
- **Interception limits** — a job's notice reaches only the main conversation
  of the session that launched it, so a headless `claude -p` run exits before
  it arrives; delivery waits on a 10 s poll; the harness's own task controls
  (TaskStop, SendMessage) do not reach an alloyd job (use `dispatch_cancel`).
  Esc is noticed only once the launcher returns (`$.process.run` takes no
  signal), so a Codex job may run for a few seconds before its cancel. Every
  Agent call whose type is in the `intercept` map starts one `node` process for
  the launcher, even when it stays on Claude. Job records are keyed by session
  id; whether `/clear` changes it, and so orphans the notices of jobs launched
  before it, is unverified. The MCP server's in-memory results map is never
  pruned (one entry per background dispatch for the server's life). An MCP
  background job cancelled by the server's exit keeps no partial log.
- **Verify runs in the host shell** — alloyd runs a `Verify:` line or `brief.verify` in the driver's shell, outside the vendor sandbox, after the delegate may have edited what it calls (a changed `npm test` script, a test file). Same since 0.2.0. Accepted: the command is the driver's own, and the report shows the diff stat so the driver can see what changed.
