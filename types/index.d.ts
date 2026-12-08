// alloyd's `$.alloyd` noun (R2-13/R2-14). Other mods that sit above alloyd may
// call it; it can be absent, so call it inside try/catch:
//   try { const u = await $.alloyd.usage() } catch { /* alloyd not loaded */ }

export type AlloydWindow = { usedPercent: number; resetsAt: number };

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

export type Alloyd = {
  // Both vendors' meters as alloyd reads them; cached about 10 s.
  usage: () => Promise<AlloydUsage>;
  // True when alloyd's interception would send this Agent call to Codex
  // (intercept map, Verify line, job cap, meters); cached about 10 s.
  wouldRoute: (call: AlloydCall) => Promise<boolean>;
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
