<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.svg">
  <img src="docs/banner-light.svg" alt="Alloy'd" width="440" />
</picture>

**A local router that spreads one coding workload across your own Claude and ChatGPT subscriptions, while each provider continues to meter and enforce its own limits.**

![version](https://img.shields.io/badge/version-0.3.13-blue?style=flat-square) ![Claude Code plugin](https://img.shields.io/badge/Claude_Code-plugin-d97757?style=flat-square) ![license](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

[Learn more →](https://seanlindsay.dev/alloyd) · [Install](#quick-start) · [Roadmap](#roadmap)

</div>

## Why

I built Alloy'd because I pay for two AI subscriptions, Claude and ChatGPT, and I kept burning through one plan's usage window while the other sat mostly idle. Alloy'd is a router that both Claude Code and Codex are made ambiently aware of, so that a substantial work unit can be dispatched to whichever side has the headroom, through the official `claude -p` and `codex exec` interfaces, on subscription auth only. It is important to understand that this is load-balancing rather than extra capacity: each provider still meters and enforces its own limits, and total compute may even rise slightly by design (see the [Disclaimer](#disclaimer)).

## Features

- **Subagent interception**: in Claude Code, the model delegates to its usual `grunt` and `reviewer` subagents, and alloyd sends those calls to Codex while Codex is under 80% of its limits, counting 10 points toward the 5-hour limit for each background Codex job already running (a `grunt` also needs Codex to have more headroom than Claude), re-running the brief's `Verify:` command itself and re-running a failed call on Claude when Codex reported no edits (and, for a `grunt`, no shell command and an unchanged working tree).
- **Usage-aware routing**: reads both providers' live usage meters (Claude's from every session, desktop and web app included) and keeps each work unit on its role's configured vendor until that vendor reaches 80% of a limit, then switches to the other if it has more headroom (a role with `prefer: "other"` goes to the CLI that isn't driving unless that one is at 80%), falling back to a static role split when live data is missing.
- **Cross-vendor failover bands**: every role's model belongs to an equivalence band (frontier, value, light, cheap), so failing over to the other vendor substitutes an equal-caliber model rather than a random one.
- **Official interfaces only**: dispatches through `claude -p` and `codex exec` in your real environment, refuses to run if either CLI is missing or would fall back to API-key billing, and blocks direct shell-outs to either with a hook on each side.
- **MCP dispatch tool**: one stdio MCP server that both Claude Code and Codex register, with background jobs you can poll (`dispatch_result`) or stop (`dispatch_cancel`), so whichever CLI is driving can route work as a tool call. A brief can carry a `verify` command, which alloyd runs itself and reports, with a diff stat, ahead of the delegate's own account.
- **One command line**: `alloyd` reports which CLI should drive your session, `alloyd dispatch` routes a single work unit, and `alloyd setup` wires up both vendors.

## Quick start

```sh
npm install -g github:SeanL128/alloyd
alloyd setup
```

In Claude Code, install the plugin:

```text
/plugin marketplace add SeanL128/alloyd
/plugin install alloyd@alloyd
```

`alloyd setup` wires up the Codex side, the usage-cache hook, and the ambient rule in your CLAUDE.md for you, then prints the few remaining steps it cannot do itself (installing the Claude Code plugin, which registers the `dispatch` MCP tool and enforcement hook, and approving Codex's one-time hook trust prompt). Every file setup modifies is backed up first as `<file>.bak.<timestamp>`, and an existing statusline keeps rendering exactly as before, since alloyd only caches the usage payload in front of it. After that, run `alloyd` any time to see which CLI should drive your session, and the routing itself happens ambiently as you work. Requires macOS or Linux and Node 23.6+, with the Claude Code and Codex CLIs installed and signed in on subscription auth (API-key auth is refused by design).

## Configuration

| Option | What it does | Default |
|--------|--------------|---------|
| `roles` | User-defined aliases, each mapping to a vendor, model, and effort level | `planner` / `builder` / `grunt` / `reviewer` |
| `bands` | Cross-vendor equivalence tiers used to substitute an equal-caliber model on failover | `frontier` / `value` / `light` / `cheap` |
| `dispatch` | Per-vendor command templates with required `{model}` and `{effort}` placeholders; the prompt goes in on stdin | official CLI invocations |
| `intercept` | Which Claude Code subagent types are routed, and the role each maps to | `grunt` → `grunt`, `reviewer` → `reviewer` |
| `holdPercent` | Claude usage at which a failed Codex job is reported instead of re-run on Claude | `95` |
| `maxCodexJobs` | Most intercepted jobs running on Codex at once | `3` |

Everything lives in `config/default.json`, is user-editable, and nothing is baked into code; set `ALLOYD_CONFIG` to point at your own file. The bundled config-setup skill (installed on both vendors by the plugin and `alloyd setup`) walks a model through personalizing it, and in Claude Code you can just ask to "set up my alloyd config".

Dispatch defaults to the MCP tool because models invoke tools more reliably than they follow shell instructions in prose; if you prefer keeping the tool schema out of context, `alloyd mode cli` switches both vendors' ambient rules to the equivalent `alloyd dispatch` command line, and `alloyd mode mcp` switches back.

More in [docs/USAGE.md](docs/USAGE.md).

## Roadmap

- [x] Routing core with usage-aware policy, cross-vendor failover, and benchmark-derived default bands
- [x] MCP dispatch server, the `alloyd` CLI, the Claude Code plugin, and scripted Codex setup, each with an enforcement hook
- [x] Claude usage refresh in every session, desktop and web app included
- [x] Subagent interception that sends `grunt` and `reviewer` calls to Codex while it is under 80% of its limits
- [ ] Native Windows support (platform-aware dispatch quoting)
- [ ] Thin CLI launcher that renders the official CLIs' streamed events

## License

[MIT](LICENSE)

## Disclaimer

Alloy'd is an independent project with no affiliation with, or endorsement by, Anthropic or OpenAI. It invokes each provider's official CLI on your own accounts, and each provider continues to meter and enforce its own usage limits; it does not bypass quotas or grant capacity beyond what you purchased. You are responsible for your accounts, your plan eligibility, and your compliance with the terms that apply to you. The project's terms-of-service assessment lives in [COMPLIANCE.md](COMPLIANCE.md), and the software is provided as-is under the MIT license.

---

<div align="center">

Built by Sean Lindsay · [seanlindsay.dev](https://seanlindsay.dev)

</div>
