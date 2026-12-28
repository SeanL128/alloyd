// alloyd's `$.alloyd` noun (R2-13/R2-14). Other mods that sit above alloyd may
// call it; it can be absent, so call it inside try/catch:
//   try { const u = await $.alloyd.usage() } catch { /* alloyd not loaded */ }

export type AlloydWindow = { usedPercent: number; resetsAt: number; minutes?: number }; // minutes: 300 or 10080, Codex only

export type AlloydVendorUsage = {
  vendor: "claude" | "codex";
  windows: AlloydWindow[];
  freshnessTs: number;
  stale: boolean;
  carried?: boolean;
};

export type AlloydUsage = { claude: AlloydVendorUsage; codex: AlloydVendorUsage };

// The Agent tool call's own fields, as a tool.call hook sees them.
export type AlloydCall = { subagent_type: string; prompt: string; description?: string };

// One Agent call alloyd routed in this session. "running" covers a job whose
// runner is still starting; a job whose runner died reads "lost". endedAt is
// set once the status is not "running". MCP dispatch jobs are not listed.
export type AlloydJob = {
  id: string;
  subagentType: string;
  description?: string;
  vendor: "claude" | "codex";
  model: string;
  effort: string;
  status: "running" | "done" | "failed" | "cancelled" | "lost";
  startedAt: number; // epoch ms
  endedAt?: number; // epoch ms
  cwd: string; // where the job ran: its worktree when the call asked for one
};

export type Alloyd = {
  // Both vendors' meters as alloyd reads them; cached about 10 s.
  usage: () => Promise<AlloydUsage>;
  // True when alloyd's interception would send this Agent call to Codex
  // (intercept map, Verify line, job cap, meters); asked afresh each time.
  wouldRoute: (call: AlloydCall) => Promise<boolean>;
  // This session's routed Agent jobs, oldest first; cached about 10 s, and
  // refreshed at once after a launch.
  jobs: () => Promise<AlloydJob[]>;
};

declare module "claude-code" {
  interface EngineInterface {
    alloyd: Alloyd;
  }
  interface PluginState {
    // The Codex meter the AbovePrompt row draws; the watcher refreshes it.
    alloyd: { codex: AlloydVendorUsage | null };
  }
}
