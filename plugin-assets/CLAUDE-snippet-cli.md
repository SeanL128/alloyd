## alloyd (ambient rule)

Delegate as you usually do; alloyd picks the vendor.

- **Subagents (Claude Code):** alloyd sends `grunt` and `reviewer` calls to
  Codex while Codex is under 80% of its limits; a grunt also needs Codex to
  have more headroom than Claude. A grunt brief needs a
  `Verify: <command>` line to be eligible (the command alone, no prose after it); alloyd re-runs it and reports the
  exit code. A reviewer's Verify line is run before the review and its output
  handed over.
- **Explicit dispatch:** run `alloyd dispatch <role> --brief <path.json>` in
  the shell to send a self-contained brief (goal, files, constraints,
  acceptance criteria) to the other vendor. Add `"verify"`, a shell command
  such as `npm test`: alloyd runs it itself and puts its exit code and the
  diff stat at the top of the result. Without it a writing dispatch comes
  back UNVERIFIED. A route that lands on your own vendor answers "keep this
  in-session".
- **Results:** a routed job ends with an `[alloyd] job …` notice naming a
  report file. Read it, treat it as a lead, and check the diff and tests.
- **Parallel work:** independent briefs may run at once; past alloyd's
  Codex job cap the rest stay on your side. Parallel writers need separate
  files or `isolation: "worktree"`.
- **Before a handoff:** list running alloyd jobs (records in
  `~/.claude/alloyd/jobs/`) and their report paths in it.

Never call `claude -p` or `codex exec` directly, and never dispatch to the
vendor you are running on.
