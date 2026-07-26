## alloyd (ambient rule)

Do lightweight coordination and planning inline. For a SUBSTANTIAL work unit
(multi-file edits, whole features, long reviews), pick a lane:

- **Dispatch** by running `alloyd dispatch <role> --brief <path.json>` in the
  shell when your own usage window is the constraint and the other vendor has
  headroom — dispatch is the only boundary where load actually spreads. It fits
  work the brief file can fully specify (goal, files, constraints, acceptance
  criteria).
- **Keep it on your side** — inline, or a subagent if your CLI has them —
  when "good" is more than the acceptance criteria can state (design, taste,
  ambiguous quality bars), or when the result would have to be read back into
  context to be trusted. That is a legitimate choice, not a fallback; it just
  doesn't spread meter load.

Never call `claude -p` or `codex exec` directly — the router picks
vendor/model/effort from live usage.
