import type { Vendor } from "./usage.ts";

// write:false = read-only sandbox for the delegate. prefer:"other" = run on the
// vendor that is not driving the session (cross-vendor review).
export type Tier = { vendor: Vendor; model: string; effort: string; write?: boolean; prefer?: "other" };
export type Band = { name: string; models: Partial<Record<Vendor, string>> };
export type RouterConfig = {
  roles: Record<string, Tier>;
  bands: Band[];
  dispatch: Record<Vendor, string>;
  intercept?: Record<string, string>; // Agent subagent_type -> role
  holdPercent?: number;
  maxCodexJobs?: number;
  calibrated?: string; // ISO date the bands were last calibrated
};
export type Route = { role: string; vendor: Vendor; model: string; effort: string; write?: boolean };

export const DEFAULT_INTERCEPT: Record<string, string> = { grunt: "grunt", reviewer: "reviewer" };

export function settings(config: RouterConfig): { intercept: Record<string, string>; holdPercent: number; maxCodexJobs: number } {
  return {
    intercept: config.intercept ?? DEFAULT_INTERCEPT,
    holdPercent: config.holdPercent ?? 95,
    maxCodexJobs: config.maxCodexJobs ?? 3,
  };
}

// Static-policy resolution: a role maps to its configured tier, verbatim.
// This is the floor — deterministic, usage-blind. Usage-aware routing (later)
// layers on top by calling substitute() when the preferred vendor is exhausted.
export function resolveRoute(config: RouterConfig, role: string): Route {
  const tier = config.roles[role];
  if (!tier) {
    const known = Object.keys(config.roles).join(", ") || "(none)";
    throw new Error(`unknown role: ${role}. known roles: ${known}`);
  }
  const route: Route = { role, vendor: tier.vendor, model: tier.model, effort: tier.effort };
  if (tier.write === false) route.write = false;
  return route;
}

// Failover substitution: swap a route to the equal-caliber model on another
// vendor, preserving effort and role. The bands table defines equivalence.
export function substitute(config: RouterConfig, route: Route, toVendor: Vendor): Route {
  if (route.vendor === toVendor) return route;
  const band = config.bands.find((b) => b.models[route.vendor] === route.model);
  if (!band) {
    throw new Error(`model ${route.model} is in no band; cannot substitute across vendors`);
  }
  const peer = band.models[toVendor];
  if (!peer) {
    throw new Error(`band ${band.name} has no ${toVendor} model — unpaired band, cannot substitute`);
  }
  return { ...route, vendor: toVendor, model: peer };
}

// The template is split on whitespace into argv (no shell); the prompt goes on
// stdin, so a legacy {prompt} token is dropped. write:false forces a read-only
// sandbox (codex) or plan mode (claude, unverified headless).
export function buildArgv(config: RouterConfig, route: Route): string[] {
  const argv = config.dispatch[route.vendor]
    .split(/\s+/)
    .filter((part) => part.length > 0 && part !== "{prompt}")
    .map((part) => part.replaceAll("{model}", route.model).replaceAll("{effort}", route.effort));
  if (route.write === false) {
    if (route.vendor === "codex") {
      const at = argv.findIndex((part) => part === "--sandbox" || part === "-s");
      if (at !== -1 && at + 1 < argv.length) argv[at + 1] = "read-only";
      else argv.push("--sandbox", "read-only");
    } else {
      argv.push("--permission-mode", "plan");
    }
  }
  return argv;
}

// Parse + validate. The key invariant: every role's model must appear in some
// band, or cross-vendor failover would dead-end at runtime. Catch it at load.
export function parseConfig(json: string): RouterConfig {
  const cfg = JSON.parse(json) as RouterConfig;
  if (!cfg || typeof cfg !== "object") throw new Error("config must be an object");
  if (!cfg.roles || typeof cfg.roles !== "object") throw new Error("config.roles is missing");
  if (!Array.isArray(cfg.bands)) throw new Error("config.bands must be an array");
  if (!cfg.dispatch || typeof cfg.dispatch !== "object") throw new Error("config.dispatch is missing");

  for (const vendor of ["claude", "codex"] as const) {
    const template = cfg.dispatch[vendor];
    if (typeof template !== "string" || template.length === 0) {
      throw new Error(`dispatch template for ${vendor} must be a non-empty string`);
    }
    for (const placeholder of ["{model}", "{effort}"]) {
      if (!template.includes(placeholder)) {
        throw new Error(`dispatch template for ${vendor} is missing ${placeholder}`);
      }
    }
    // Templates run as argv without a shell: quoting or shell syntax would be
    // passed through literally, so refuse it at load.
    if (/['"`$|;&<>()\\]/.test(template)) {
      throw new Error(`dispatch template for ${vendor} must be plain words (no quotes or shell syntax); the prompt goes on stdin`);
    }
  }

  for (const [role, tier] of Object.entries(cfg.roles)) {
    if (!tier || typeof tier !== "object") throw new Error(`role ${role} must be an object`);
    if (tier.vendor !== "claude" && tier.vendor !== "codex") {
      throw new Error(`role ${role} vendor must be claude or codex`);
    }
    if (typeof tier.model !== "string" || tier.model.length === 0) {
      throw new Error(`role ${role} model must be a non-empty string`);
    }
    if (typeof tier.effort !== "string" || tier.effort.length === 0) {
      throw new Error(`role ${role} effort must be a non-empty string`);
    }
    if (tier.write !== undefined && typeof tier.write !== "boolean") throw new Error(`role ${role} write must be a boolean`);
    if (tier.prefer !== undefined && tier.prefer !== "other") throw new Error(`role ${role} prefer must be "other"`);
  }
  for (let i = 0; i < cfg.bands.length; i++) {
    const band = cfg.bands[i];
    if (!band || typeof band !== "object") throw new Error(`band ${i} must be an object`);
    if (typeof band.name !== "string" || band.name.length === 0) {
      throw new Error(`band ${i} name must be a non-empty string`);
    }
    if (!band.models || typeof band.models !== "object") {
      throw new Error(`band ${band.name} models must be an object`);
    }
    let namedVendors = 0;
    for (const vendor of ["claude", "codex"] as const) {
      if (vendor in band.models) {
        const model = band.models[vendor];
        if (typeof model !== "string" || model.length === 0) {
          throw new Error(`band ${band.name} model for ${vendor} must be a non-empty string`);
        }
        namedVendors++;
      }
    }
    if (namedVendors === 0) {
      throw new Error(`band ${band.name} must name a model for at least one vendor`);
    }
  }
  for (const [role, tier] of Object.entries(cfg.roles)) {
    if (!cfg.bands.some((band) => band.models[tier.vendor] === tier.model)) {
      throw new Error(`role ${role} model "${tier.model}" is in no band under vendor ${tier.vendor} — failover would dead-end`);
    }
  }
  if (cfg.intercept !== undefined) {
    if (!cfg.intercept || typeof cfg.intercept !== "object") throw new Error("config.intercept must be an object");
    for (const [type, role] of Object.entries(cfg.intercept)) {
      if (!cfg.roles[role]) throw new Error(`intercept ${type} names unknown role ${role}`);
    }
  }
  for (const key of ["holdPercent", "maxCodexJobs"] as const) {
    const value = cfg[key];
    if (value !== undefined && (typeof value !== "number" || !(value >= 0))) throw new Error(`config.${key} must be a non-negative number`);
  }
  if (cfg.calibrated !== undefined && Number.isNaN(Date.parse(cfg.calibrated))) throw new Error("config.calibrated must be an ISO date");
  return cfg;
}
