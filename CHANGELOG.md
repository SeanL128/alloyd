# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.3.13] - 2026-12-27

### Fixed
- Launches that race for a Codex slot can no longer pass the limit after one of them crashes or stalls, for example when the laptop sleeps. The slot lock expired after 10 seconds, so another launch could break a lock that was still in use. The lock now never expires while its holder is alive, and the operating system frees it if the holder dies. Restart open sessions after updating: 0.3.12 and 0.3.13 don't see each other's lock.
- modboard's check for whether a call will go to Codex now asks again each time. It could reuse an answer up to 10 seconds old, from before the last launch, which let a call past Claude's usage hold and then kept it on Claude.
- A call refused because no Codex slot is free no longer blames another launch, which was not always the cause.

## [0.3.12] - 2026-12-27

### Fixed
- Parallel `grunt` and `reviewer` calls no longer all go to Codex just because its meter is still under 80%. The meter shows only what is already spent, so three reviews launched at 67% used up the limit and all failed. Each intercepted call or background `dispatch` running on Codex now counts as 10 more points of the 5-hour limit, in the 80% check and in a `grunt`'s comparison with Claude. At 67%, two reviews can run and a third stays on Claude. The `dispatch` tool's routing is unchanged.
- The plugin and marketplace descriptions said work goes to the subscription with more headroom. They now say it moves off one as that one nears its limit.

## [0.3.11] - 2026-12-27

### Fixed
- When a role's vendor is at 80% or more and the other vendor's usage is unknown, the routing reason no longer says "preferred vendor has headroom". It says the other vendor's usage is unknown and adds a warning. The route is unchanged.
- An accented letter, emoji or other multi-byte character in a delegate's output is no longer garbled when it arrives split across two chunks.
- The README said each work unit goes to whichever subscription has more headroom. It now says when the router actually switches vendors.

## [0.3.10] - 2026-12-27

### Changed
- The MCP `status` tool no longer lists every job from the last 24 hours, which could put 15 KB into a session on a busy day. It lists running jobs, intercepted jobs whose notice was not delivered, jobs whose worktree still exists, and the 5 newest other finished jobs. It then counts the rest and names the folder that holds their records.

## [0.3.9] - 2026-12-27

### Fixed
- alloyd no longer keeps sending work to Codex after Codex reaches its usage limit. A refused Codex run ends with a usage reading that has no numbers, and alloyd then ignored that whole session, including its last real reading. It could show 66% while Codex was full.
- A usage-limit refusal now counts as 100% until the reset time Codex gives, even when another device spent the plan. A newer reading from a successful run ends that early. A limit on a single model does not count.

## [0.3.8] - 2026-12-27

### Fixed
- A `grunt` that fails in the middle of a shell command is no longer re-run on Claude. Only finished commands were counted, so a command cut off by a timeout or crash looked like no command at all, and its edits could be made twice.
- Cleanup keeps an isolated worktree that holds gitignored files, such as `.env.local`. Git counts such a worktree as clean, so it was removed with those files. A worktree with installed dependencies or build output now also stays until you remove it.
- A failed job more than a day old is never re-run on Claude. If its worktree was kept, resuming the session still delivers the notice.

## [0.3.7] - 2026-12-27

### Changed
- Job history lasts longer than a day. Records and briefs older than 24 hours move to `~/.claude/alloyd/history/` instead of being deleted. Records, briefs and reports are kept 30 days, raw logs 7. `status` and `dispatch_result` do not read the archive. A job whose worktree still holds edits is not archived.

### Fixed
- The README now says when a failed `grunt` is re-run on Claude: only when Codex reported no edits and no completed shell command.

## [0.3.6] - 2026-12-27

### Fixed
- Grunt and reviewer report files keep up to 32 KB of the delegate's message. The old 6 KB cap cut the middle out of most reviews. Explicit dispatch results stay at 6 KB, since they go straight into the session's context.
- The ambient rule and docs now state the real reviewer routing: `reviewer` calls go to Codex while Codex is under 80% of its limits. They said Codex also needed more headroom than Claude, which is true only for `grunt`.

## [0.3.5] - 2026-12-27

### Changed
- Default bands recalibrated for Claude Opus 5.6 and Claude Sonnet 5.6. Sonnet 5.6 now pairs with GPT-6.2 Sol, and Opus 5.6 still fails over to Sol. GPT-6.3 Astra is left out on cost. GPT-6.1 Terra moves to a new `light` band and still fails over to Sonnet.
- The config-setup skill no longer offers a Fable variant. Opus 5.6 scores higher at medium and high effort for less.

## [0.3.4] - 2026-12-27

### Fixed
- Open sessions no longer each run a Codex usage probe at every 5-hour reset. A Codex window past its reset now reads as 0%, so alloyd probes only when Codex has no reading at all. Before, idle sessions fired probes in bursts, and each one started the next 5-hour window.
- A failed reviewer job is re-run on Claude even when Codex had run shell commands. The read-only sandbox already rules out edits. Grunt jobs keep the stricter check.
- A failed Codex run reports Codex's own error message, not only its exit code.

## [0.3.3] - 2026-12-16

### Fixed
- A grunt or reviewer job whose runner dies (SIGKILL, crash) no longer leaves its vendor running unseen. The next read of the job list stops the vendor and marks the job `lost` with the reason. Before, the vendor ran on with no time limit while the job read `lost` and its cap slot was free.
- Verify runs inside a grunt or reviewer job are on the job record, so a cancel or that cleanup reaches them too.
- Cancelling a `lost` job stops any of its processes still alive. The job stays `lost`.
- A pid whose start time `ps` can't report counts as alive, so the job is not marked `lost` by mistake, and alloyd never signals it.

### Changed
- README version badge is current again.

## [0.3.2] - 2026-12-08

### Fixed
- A cancelled job stays `cancelled`. A writer that read the record just before a cancel could save its stale copy over the cancel, and the job then read `running` or `lost`. Every record write now checks the cancel marker before and after it lands.
- A job cancelled after its delegate finished keeps its files, diff stat and verify result. The cancelled notice shows them, and a hook cancel no longer suppresses the notice of a job that left edits or finished first.
- A cancel kills the job's processes even when another writer already marked the record cancelled.
- A background `dispatch` cancelled before its vendor or verify run started stops that run as soon as it spawns.
- A failed job a cancel reached is never re-run on Claude.
- A cancel keeps its own time and reason when the job finishes after it.
- `dispatch_cancel` refuses a job id with path parts.

### Changed
- Claiming delivery no longer writes the job record; the `.delivered` marker alone records the claim.

## [0.3.1] - 2026-12-08

### Added
- `$.alloyd.jobs()`: the Agent calls alloyd routed in this session, running and finished (id, subagentType, description, vendor, model, effort, status, startedAt, endedAt, cwd). A job whose runner died reads `lost`. Cached about 10 s, dropped at each launch. MCP dispatch jobs carry no session id and are not listed. The `AlloydJob` type is in `types/index.d.ts`.

### Fixed
- A killed pre-review check now reads "no exit code: killed or failed to start" in the reviewer prompt and report, not "exit null".
- The first line of a diff stat keeps its leading space.

### Docs
- A `Verify:` line holds the command alone; alloyd runs the whole line in a shell, so prose after it breaks the run.
- Failure modes note that verify runs in the host shell, outside the vendor sandbox.

## [0.3.0] - 2026-12-08

### Added
- The `dispatch` brief takes an optional `verify` shell command. alloyd runs it itself (after the dispatch for writing roles, before it for read-only roles) and opens the result with an `[alloyd check]` line: the verify exit code and a `git diff --stat` summary with deletions flagged. A writing dispatch with no `verify` is marked UNVERIFIED.

## [0.2.1] - 2026-12-08

### Fixed
- A failed intercepted call is re-run on Claude only when Codex ran no shell commands. Shell edits leave no file-change event and, outside the repo, no trace in the tree snapshot, so the call could run twice.
- Job reports count Codex's shell commands next to the patched-file count.

### Changed
- The `status` JSON field `ageSeconds` is now `durationSeconds`: it always held the run's duration.

## [0.2.0] - 2026-12-08

### Added
- Subagent interception in Claude Code: `grunt` and `reviewer` subagent calls go to Codex when Codex has more headroom, with the brief's `Verify:` command re-run by alloyd and a failed call with no edits re-run on Claude.
- A Codex badge on routed subagent rows and a Codex meter row above the prompt.
- Job records under `~/.claude/alloyd/jobs/`, shared by intercepted calls and MCP background dispatches, plus the `dispatch_cancel` MCP tool.
- `grunt` default role, and the `intercept`, `holdPercent` and `maxCodexJobs` config keys; roles can set `write: false` and `prefer: "other"`.
- `--cwd` for `alloyd dispatch`.
- Warnings when a band's Codex model is missing or legacy, or the config's calibration date is over 90 days old.

### Changed
- The ambient rule now tells the model to delegate as usual instead of choosing between dispatching and keeping work in-session.
- A route that lands on the driving CLI answers "keep this in-session" instead of spawning a copy of itself.
- Dispatch output is capped at 6 KB, with the full log written to `~/.claude/alloyd/logs/`.

## [0.1.3] - 2026-12-08

### Added
- A usage writer that refreshes Claude's usage in every session, desktop and web app included.

### Changed
- Default bands recalibrated to current models.
