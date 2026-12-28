import { resolveRoute, substitute, type Route, type RouterConfig } from "./config.ts";
import { known, maxUsed, type Vendor, type VendorUsage } from "./usage.ts";

export type Selection = {
  route: Route;
  reason: string;
  warn?: string;
  substituted: boolean;
};

// ASSUMPTION: Keep the pinned threshold local because usage.ts may only export known/maxUsed.
const HOT_PERCENT = 80;

// prefer:"other" (cross-vendor review): move off the driving vendor unless the
// other one is hot. Applied after the headroom rule, so a hot meter still wins.
export function selectRoute(
  config: RouterConfig,
  role: string,
  usage: { claude: VendorUsage; codex: VendorUsage },
  driver?: Vendor,
): Selection {
  const selection = selectByHeadroom(config, role, usage);
  if (config.roles[role]?.prefer !== "other" || !driver || selection.route.vendor !== driver) return selection;
  const other: Vendor = driver === "claude" ? "codex" : "claude";
  if (known(usage[other]) && maxUsed(usage[other]) >= HOT_PERCENT) {
    return { ...selection, reason: `prefers the non-driving vendor, but ${other} is hot (${Math.round(maxUsed(usage[other]))}%) — staying on ${driver}` };
  }
  try {
    return { route: substitute(config, selection.route, other), reason: `prefers the non-driving vendor → ${other}`, substituted: true };
  } catch {
    return { ...selection, reason: `prefers the non-driving vendor, but ${selection.route.model} has no ${other} peer — staying` };
  }
}

function selectByHeadroom(
  config: RouterConfig,
  role: string,
  usage: { claude: VendorUsage; codex: VendorUsage },
): Selection {
  const route = resolveRoute(config, role);
  const preferred = usage[route.vendor];
  if (!known(preferred)) {
    return { route, reason: "usage unknown → static policy", substituted: false };
  }

  const otherVendor: Vendor = route.vendor === "claude" ? "codex" : "claude";
  const other = usage[otherVendor];
  const preferredUsed = maxUsed(preferred);

  if (preferredUsed >= HOT_PERCENT && !known(other)) {
    return {
      route,
      reason: `${route.vendor} hot but ${otherVendor} usage unknown — staying`,
      warn: `${route.vendor} ${Math.round(preferredUsed)}% and ${otherVendor} usage unknown — staying on configured vendor`,
      substituted: false,
    };
  }

  if (preferredUsed >= HOT_PERCENT) {
    const otherUsed = maxUsed(other);
    if (otherUsed < preferredUsed) {
      try {
        return {
          route: substitute(config, route, otherVendor),
          reason: `${route.vendor} ${Math.round(preferredUsed)}% vs ${otherVendor} ${Math.round(otherUsed)}% → substituting to ${otherVendor}`,
          substituted: true,
        };
      } catch {
        return {
          route,
          reason: `${route.vendor} hot but ${route.model} has no ${otherVendor} peer — staying`,
          warn: `${route.vendor} ${Math.round(preferredUsed)}% and no equal-band peer on ${otherVendor} (unpaired band)`,
          substituted: false,
        };
      }
    }
    if (otherUsed >= HOT_PERCENT) {
      return {
        route,
        reason: "both hot — staying on configured vendor",
        warn: `both meters hot (${route.vendor} ${Math.round(preferredUsed)}%, ${otherVendor} ${Math.round(otherUsed)}%) — staying on configured vendor`,
        substituted: false,
      };
    }
  }

  return { route, reason: "preferred vendor has headroom", substituted: false };
}
