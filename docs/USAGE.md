# Usage

Every command lives under the single `alloyd` binary. Run `alloyd help` for the
short version of this page.

## alloyd (or alloyd status)

Reads both usage meters and answers "which CLI should drive this session?".

```sh
alloyd            # human-readable meters + verdict
alloyd --json     # same data as JSON
alloyd --no-probe # skip the active Codex probe when its data is stale
```

## alloyd dispatch

Routes one work unit through the router: resolves the role against your config
and live usage, builds the vendor command, and runs it in your real
environment.

```sh
alloyd dispatch <role> --brief <path.json> [--cwd <dir>] [--dry-run] [--no-probe]
```

The brief file is the entire prompt the dispatched model sees (dispatched work
starts cold), so it must be self-contained: goal, files, constraints, and
acceptance criteria. `--cwd` runs the dispatched CLI in another directory.
`--dry-run` prints the resolved route and command without executing it. A
route that lands on the CLI you are driving from answers "keep this
in-session" instead of spawning a copy of itself. Returned output is capped
(6 KB, head and tail; a subagent report file keeps up to 32 KB of the
delegate's message) and the full log is written to
`~/.claude/alloyd/logs/<id>.log`.

The brief may also carry `verify`, a shell command such as `npm test`. alloyd
runs it itself in the dispatch folder: after the dispatch for writing roles,
and before it for read-only roles (`write: false`, such as `reviewer`), whose
delegate gets the output. Every brief dispatch starts its result with an
`[alloyd check]` line: the verify exit code (`VERIFY FAILED (exit N)` when it
fails, `UNVERIFIED` when a writing dispatch had no `verify`) and the
`git diff --stat` summary since launch, with `⚠` when lines were deleted. The
verify output and the full diff stat follow the delegate's report. A failed
verify does not fail the dispatch: the delegate's run and the check are
reported apart. In a background dispatch the diff may include your own edits
made while it ran.

A grounding pack (a capped repo file map) is appended to every dispatch prompt
so the cold subagent gets exact paths up front; set `ALLOYD_NO_GROUNDING=1` to
disable it. Dispatched CLIs run with JSON output (`--output-format json` /
`--json` in the dispatch templates) and alloyd extracts the final message, so
the result reads like a subagent's report rather than a raw terminal dump.

Via the MCP tool, `dispatch` also accepts `background: true`: it returns a job
id immediately and the work runs detached. Poll it with the `dispatch_result`
tool, or stop it with `dispatch_cancel`, which kills its whole process group.
Use this to fan out independent work units in parallel instead of blocking on
each dispatch. The MCP `status` tool lists running jobs, intercepted jobs whose
notice was not delivered, jobs whose worktree still exists, and the 5 newest
other finished jobs. It counts the rest and names the folder that holds their records.

## Subagent interception (Claude Code)

With the plugin installed, nothing changes in how you work: the model
delegates to its usual subagents, and alloyd decides the vendor. A call to a
subagent type listed in the config's `intercept` map (by default
`grunt` and `reviewer`) goes to Codex while Codex is under 80% of its limits and
under `maxCodexJobs`. A `grunt` also needs Codex to have more headroom than
Claude; `reviewer` does not, because its role sets `prefer: "other"`. Each
intercepted call or background `dispatch` already running on Codex counts as 10
more points of its 5-hour limit in both checks, so parallel calls don't all start
just under the line: with that limit at 67%, two reviewers can run. Otherwise
the call runs on Claude as usual with a note naming the reason. A `grunt` brief is eligible
only when it carries a `Verify: <command>` line (the command alone: alloyd runs the whole line in a shell, so prose after it breaks the run), which alloyd re-runs itself
after Codex finishes.

A routed call shows a Codex badge on its row, and a Codex meter row sits above
the prompt. When the job finishes, a notice names the job, its route, the
Verify exit code and the report path; read the report and treat it as a lead.
A Codex failure that reported no edits (and, for a `grunt`, ran no shell command
and left the working tree unchanged) is re-run on Claude unless Claude usage is
unknown or at `holdPercent`; a failure that left edits is reported with its
diff and never re-run. A job more than a day old is never re-run either. Calls
that ask for `isolation: "worktree"` run in their own git worktree.

Job files live under `~/.claude/alloyd/` (`jobs/`, `reports/`, `logs/`,
`history/`, `worktrees/`). When the MCP server starts, it moves job records and
their briefs older than 24 hours to `history/`, and removes a worktree only when
it holds no edits and no gitignored files. Otherwise the job keeps all its files
until you remove the worktree. Copy out what you want first, then run
`git -C <repo> worktree remove --force <path>` and
`git -C <repo> branch -D alloyd/<job id>`: both delete unmerged work for good.
`git -C <path> worktree list` shows the repo on its first line.
`status` and `dispatch_result` read only `jobs/`, so open the files in
`history/` directly. Records, briefs and reports are deleted after 30 days, raw
logs after 7.

## alloyd setup

Wires up everything it can on both vendors and prints the few steps it cannot
do itself. Idempotent: re-running replaces alloyd's own blocks and never
duplicates them, and every file it touches gets a timestamped `.bak` first.

```sh
alloyd setup [--dry-run] [--dispatch <mcp|cli>]
```

Handled for you: the Claude Code statusline cache hook in
`~/.claude/settings.json`, the ambient rule in `~/.claude/CLAUDE.md`, and the
Codex side (`~/.codex/AGENTS.md` rule, MCP server registration in
`config.toml`, enforcement hook in `hooks.json`, and the config-setup skill).
Left for you: installing the Claude Code plugin and approving Codex's one-time
hook trust prompt. In Claude Code, run:

```text
/plugin marketplace add SeanL128/alloyd
/plugin install alloyd@alloyd
```

## alloyd update

Alias of `setup`: re-runs the same idempotent wiring. Use it after upgrading
alloyd so refreshed snippets, hook paths, and skills land in place. Your chosen
dispatch mode and any personalized config are preserved.

## alloyd mode

Switches how the ambient rules tell models to dispatch work, on both vendors
at once.

```sh
alloyd mode mcp   # dispatch via the MCP tool (default)
alloyd mode cli   # dispatch via `alloyd dispatch` shell calls
```

The default is `mcp` because a tool in the model's toolbox is invoked more
reliably than a shell instruction in prose, and a missed dispatch costs more
meter spread than a tool schema costs tokens. `cli` keeps the MCP schema out
of context entirely, which is lighter per session; if you use it, make sure
`alloyd` is on the PATH both CLIs see.

## Configuration

Routing behavior lives in `config/default.json` (`roles`, `bands`,
`dispatch`), is entirely user-editable, and can be pointed elsewhere with the
`ALLOYD_CONFIG` environment variable (else `~/.claude/alloyd/active.json`,
else the shipped default; `alloyd status` names which one is in use).

Optional top-level keys: `intercept` (subagent type to role, default `grunt`
and `reviewer`), `holdPercent` (default `95`), and `maxCodexJobs` (default
`3`). A role may also set `write: false` to run read-only (Codex's read-only
sandbox, Claude's plan mode) and `prefer: "other"` to always target the vendor
you are not driving from. The bundled config-setup skill walks a
model through personalizing it.
