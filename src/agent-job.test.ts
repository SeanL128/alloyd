import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideIntercept, deliverableJobs, findAgentBody, launchAgentJob, verifyLine } from "./agent-job.ts";
import { readJob } from "./jobs.ts";
import { verifyVendor } from "./preflight.ts";
import type { RouterConfig } from "./config.ts";
import type { VendorUsage } from "./usage.ts";

const CONFIG: RouterConfig = {
  roles: {
    grunt: { vendor: "codex", model: "gpt-6.1-terra", effort: "medium" },
    reviewer: { vendor: "claude", model: "claude-opus-5-5", effort: "high", write: false, prefer: "other" },
  },
  bands: [
    { name: "frontier", models: { claude: "claude-opus-5-5", codex: "gpt-6.2-sol" } },
    { name: "value", models: { claude: "claude-sonnet-5-5", codex: "gpt-6.1-terra" } },
  ],
  dispatch: { claude: "claude -p --model {model} --effort {effort}", codex: "codex exec -m {model} -c model_reasoning_effort={effort}" },
};

function usage(claude: number | null, codex: number | null): { claude: VendorUsage; codex: VendorUsage } {
  const now = Date.now() / 1000;
  const reading = (vendor: "claude" | "codex", used: number | null): VendorUsage =>
    used === null
      ? { vendor, windows: [], freshnessTs: 0, stale: true }
      : { vendor, windows: [{ usedPercent: used, resetsAt: now + 3600 }], freshnessTs: now, stale: false };
  return { claude: reading("claude", claude), codex: reading("codex", codex) };
}

const GRUNT = { subagentType: "grunt", prompt: "Rename foo to bar.\nVerify: npm test" };
const REVIEWER = { subagentType: "reviewer", prompt: "Review the diff." };

test("verifyLine reads a Verify: line anywhere in the brief", () => {
  assert.equal(verifyLine("do x\n  Verify:  npm test -- --grep y  \nmore"), "npm test -- --grep y");
  assert.equal(verifyLine("no line here; Verify: inline does not count"), undefined);
  assert.equal(verifyLine("Verify:   "), undefined);
});

test("decideIntercept: grunt goes to codex when Codex has more headroom", () => {
  const decision = decideIntercept(CONFIG, GRUNT, usage(70, 20), 0);
  assert.ok("route" in decision);
  if (!("route" in decision)) return;
  assert.deepEqual([decision.route.vendor, decision.route.model, decision.verify, decision.write], ["codex", "gpt-6.1-terra", "npm test", true]);
});

test("decideIntercept: the stay matrix", () => {
  const cases: Array<[string, ReturnType<typeof decideIntercept>, RegExp]> = [
    ["unmapped type", decideIntercept(CONFIG, { subagentType: "Explore", prompt: "x" }, usage(70, 20), 0), /not in the intercept map/],
    ["grunt without Verify", decideIntercept(CONFIG, { subagentType: "grunt", prompt: "x" }, usage(70, 20), 0), /no `Verify: <cmd>` line/],
    ["codex unknown", decideIntercept(CONFIG, GRUNT, usage(70, null), 0), /Codex usage unknown/],
    ["codex hot", decideIntercept(CONFIG, GRUNT, usage(99, 85), 0), /Codex is hot \(85%\)/],
    ["claude has as much headroom", decideIntercept(CONFIG, GRUNT, usage(20, 20), 0), /Claude has as much headroom/],
    ["cap reached", decideIntercept(CONFIG, GRUNT, usage(70, 20), 3), /3 Codex jobs already running \(maxCodexJobs 3\)/],
    ["map to undefined role", decideIntercept({ ...CONFIG, intercept: { grunt: "ghost" } }, GRUNT, usage(70, 20), 0), /does not define/],
  ];
  for (const [name, decision, pattern] of cases) {
    assert.ok("stay" in decision, name);
    if ("stay" in decision) assert.match(decision.stay, pattern, name);
  }
});

test("decideIntercept: reviewer goes cross-vendor read-only without a Verify line, even when Claude is cooler", () => {
  const decision = decideIntercept(CONFIG, REVIEWER, usage(10, 40), 0);
  assert.ok("route" in decision);
  if (!("route" in decision)) return;
  assert.deepEqual([decision.route.vendor, decision.route.model, decision.write, decision.verify], ["codex", "gpt-6.2-sol", false, undefined]);
});

test("decideIntercept: a custom intercept map and cap apply", () => {
  const cfg: RouterConfig = { ...CONFIG, intercept: { worker: "grunt" }, maxCodexJobs: 1 };
  assert.ok("route" in decideIntercept(cfg, { ...GRUNT, subagentType: "worker" }, usage(70, 20), 0));
  assert.ok("stay" in decideIntercept(cfg, GRUNT, usage(70, 20), 0));
  assert.ok("stay" in decideIntercept(cfg, { ...GRUNT, subagentType: "worker" }, usage(70, 20), 1));
});

test("decideIntercept: each running Codex job counts as 10 points toward 80%", () => {
  for (const [codex, jobs] of [[0, 3], [59, 3], [60, 2], [69, 2], [70, 1], [79, 1], [79.9, 1], [80, 0]] as const) {
    for (let running = 0; running < 4; running++) {
      const decision = decideIntercept(CONFIG, REVIEWER, usage(10, codex), running);
      assert.equal("route" in decision, running < jobs, `codex ${codex}%, ${running} running`);
      if ("route" in decision) assert.equal(decision.maxJobs, jobs, `maxJobs at ${codex}%`);
    }
  }
  assert.deepEqual(decideIntercept(CONFIG, REVIEWER, usage(46, 67), 2), { stay: "Codex is hot (67% + 2 running jobs = 87%)" });
});

test("decideIntercept: running jobs count on the 5-hour limit, not the weekly one", () => {
  const both = (five: number, week: number) => {
    const u = usage(10, five);
    u.codex.windows = [{ ...u.codex.windows[0]!, minutes: 300 }, { usedPercent: week, resetsAt: Date.now() / 1000 + 400_000, minutes: 10080 }];
    return u;
  };
  const weekly = decideIntercept(CONFIG, REVIEWER, both(5, 72), 2);
  assert.ok("route" in weekly && weekly.maxJobs === 3, JSON.stringify(weekly));
  assert.equal(weekly.reason, "claude 10% vs codex 72%");
  assert.deepEqual(decideIntercept(CONFIG, REVIEWER, both(65, 72), 2), { stay: "Codex is hot (65% + 2 running jobs = 85%)" });
  assert.deepEqual(decideIntercept(CONFIG, REVIEWER, both(5, 81), 1), { stay: "Codex is hot (81%)" });
});

test("decideIntercept: running jobs also count when a grunt compares Codex with Claude", () => {
  const first = decideIntercept(CONFIG, GRUNT, usage(46, 40), 0);
  assert.ok("route" in first && first.maxJobs === 1, JSON.stringify(first));
  assert.deepEqual(decideIntercept(CONFIG, GRUNT, usage(46, 40), 1), { stay: "Claude has as much headroom (claude 46% vs codex 40% + 1 running job = 50%)" });
  assert.deepEqual(decideIntercept(CONFIG, GRUNT, usage(50, 40), 1), { stay: "Claude has as much headroom (claude 50% vs codex 40% + 1 running job = 50%)" });
  assert.ok("route" in decideIntercept(CONFIG, GRUNT, usage(51, 40), 1));
  const tie = decideIntercept(CONFIG, GRUNT, usage(69.9, 49.9), 0); // 49.9 + 2 jobs is exactly 69.9
  assert.ok("route" in tie && tie.maxJobs === 2, JSON.stringify(tie));
  // Claude unknown: only the 80% check applies.
  assert.ok("route" in decideIntercept(CONFIG, GRUNT, usage(null, 60), 1));
});

const dir = mkdtempSync(join(tmpdir(), "alloyd-agents-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("findAgentBody strips frontmatter, matches by name, user agents before project", () => {
  const home = join(dir, "home");
  const project = join(dir, "project");
  mkdirSync(join(home, ".claude", "agents"), { recursive: true });
  mkdirSync(join(project, ".claude", "agents"), { recursive: true });
  writeFileSync(join(home, ".claude", "agents", "worker.md"), "---\nname: grunt\nmodel: sonnet\n---\n\nUser grunt body.\n");
  writeFileSync(join(project, ".claude", "agents", "grunt.md"), "---\nname: grunt\n---\nProject grunt body.");
  writeFileSync(join(project, ".claude", "agents", "reviewer.md"), "No frontmatter reviewer.");

  assert.equal(findAgentBody("grunt", project, home), "User grunt body.");
  assert.equal(findAgentBody("reviewer", project, home), "No frontmatter reviewer.");
  assert.equal(findAgentBody("missing", project, home), undefined);
});

// A launch against a temp git repo and a fresh ALLOYD_HOME (which does not exist yet).
function withLaunchHome(fn: (root: string, repo: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "alloyd-launch-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(join(repo, "a.js"), "x\n");
  const configFile = join(root, "config.json");
  writeFileSync(configFile, JSON.stringify(CONFIG));
  const saved = { home: process.env.ALLOYD_HOME, config: process.env.ALLOYD_CONFIG };
  process.env.ALLOYD_HOME = join(root, "home");
  process.env.ALLOYD_CONFIG = configFile;
  try {
    fn(root, repo);
  } finally {
    process.env.ALLOYD_HOME = saved.home;
    process.env.ALLOYD_CONFIG = saved.config;
    if (saved.home === undefined) delete process.env.ALLOYD_HOME;
    if (saved.config === undefined) delete process.env.ALLOYD_CONFIG;
    rmSync(root, { recursive: true, force: true });
  }
}

// Regression: on a fresh ALLOYD_HOME the spec was written before anything made jobs/ (first live e2e).
test("launchAgentJob launches on a fresh alloyd home, under the hook's id", (t) => {
  if (!verifyVendor("codex").ok) return t.skip("codex not installed here");
  withLaunchHome((root, repo) => {
    let spawned = "";
    const out = launchAgentJob(
      { id: "mxf0at5g-hook01", subagentType: "grunt", prompt: "Do it.\nVerify: true", description: "d", cwd: repo, session: "s1" },
      { usage: usage(70, 9), spawnRunner: (id) => ((spawned = id), undefined) },
    );
    assert.ok("launched" in out, JSON.stringify(out));
    assert.equal(out.launched.id, "mxf0at5g-hook01");
    assert.equal(spawned, out.launched.id);
    assert.ok(existsSync(join(root, "home", "jobs", `${out.launched.id}.spec.json`)));
    const record = readJob(out.launched.id);
    assert.equal(record?.status, "starting");
    assert.equal(record?.pid, process.pid, "the launcher holds the record until the runner takes it");
    assert.ok(record?.pidStart && record.launchedAt && record.specFile);
  });
});

// 2026-12-27: three reviews launched within a minute at 67% took Codex to its limit, and all failed.
test("launchAgentJob keeps the third parallel review on Claude at 67%", (t) => {
  if (!verifyVendor("codex").ok) return t.skip("codex not installed here");
  withLaunchHome((_, repo) => {
    const launch = () => launchAgentJob({ ...REVIEWER, cwd: repo, session: "s1" }, { usage: usage(46, 67), spawnRunner: () => undefined });
    assert.ok("launched" in launch());
    assert.ok("launched" in launch());
    assert.deepEqual(launch(), { stay: "Codex is hot (67% + 2 running jobs = 87%)" });
  });
});

test("launchAgentJob: a slot taken by a launch with no record yet counts too", (t) => {
  if (!verifyVendor("codex").ok) return t.skip("codex not installed here");
  withLaunchHome((root, repo) => {
    mkdirSync(join(root, "home", "slots"), { recursive: true });
    writeFileSync(join(root, "home", "slots", "2"), "mxf0at5g-racer1");
    const out = launchAgentJob({ ...REVIEWER, cwd: repo, session: "s1" }, { usage: usage(46, 75), spawnRunner: () => assert.fail("must not launch") });
    assert.deepEqual(out, { stay: "another launch took the last Codex slot (1 at most now)" });
  });
});

test("launchAgentJob ignores a malformed hook id", (t) => {
  if (!verifyVendor("codex").ok) return t.skip("codex not installed here");
  withLaunchHome((_, repo) => {
    const out = launchAgentJob({ id: "../../x", subagentType: "grunt", prompt: "Do it.\nVerify: true", cwd: repo }, { usage: usage(70, 9), spawnRunner: () => undefined });
    assert.ok("launched" in out && /^[0-9a-z]+-[0-9a-z]+$/.test(out.launched.id), JSON.stringify(out));
  });
});

test("a refusal after the record exists frees the slot and leaves nothing to deliver", (t) => {
  if (!verifyVendor("codex").ok) return t.skip("codex not installed here");
  withLaunchHome((root, repo) => {
    // A repo with no commit has no HEAD, so `git worktree add` fails.
    const out = launchAgentJob(
      { id: "mxf0at5g-wt0001", subagentType: "grunt", prompt: "Do it.\nVerify: true", cwd: repo, session: "s1", isolation: "worktree" },
      { usage: usage(70, 9), spawnRunner: () => assert.fail("no runner on a refusal") },
    );
    assert.deepEqual(out, { stay: "could not create the requested worktree" });
    assert.equal(readJob("mxf0at5g-wt0001")?.delivered, true);
    assert.deepEqual(deliverableJobs("s1").deliver, []);
    assert.equal(existsSync(join(root, "home", "slots", "0")), false);
  });
});

test("a failed or cancelled launch removes its worktree, even with ignored files a checkout hook made", (t) => {
  if (!verifyVendor("codex").ok) return t.skip("codex not installed here");
  withLaunchHome((root, repo) => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    writeFileSync(join(repo, ".gitignore"), ".env.local\n");
    git("add", ".");
    git("commit", "-qm", "c");
    const hooks = join(root, "hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\necho x > .env.local\n", { mode: 0o755 });
    git("config", "core.hooksPath", hooks);
    const id = "mxf0at5g-wt0002";
    const path = join(root, "home", "worktrees", id);
    const out = launchAgentJob(
      { id, subagentType: "grunt", prompt: "Do it.\nVerify: true", cwd: repo, session: "s1", isolation: "worktree" },
      { usage: usage(70, 9), spawnRunner: () => {
        assert.equal(existsSync(join(path, ".env.local")), true, "the hook ran");
        throw new Error("no runner");
      } },
    );
    assert.deepEqual(out, { stay: "launch failed: no runner" });
    assert.equal(existsSync(path), false);

    // The same hook, with a cancel that lands while the worktree is being made.
    const cancelled = "mxf0at5g-wt0003";
    const marker = join(root, "home", "jobs", `${cancelled}.cancel`);
    writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\necho x > .env.local\ntouch "${marker}"\n`, { mode: 0o755 });
    const second = launchAgentJob(
      { id: cancelled, subagentType: "grunt", prompt: "Do it.\nVerify: true", cwd: repo, session: "s1", isolation: "worktree" },
      { usage: usage(70, 9), spawnRunner: () => assert.fail("no runner after a cancel") },
    );
    assert.deepEqual(second, { stay: "the launch was cancelled" });
    assert.equal(existsSync(join(root, "home", "worktrees", cancelled)), false);
  });
});
