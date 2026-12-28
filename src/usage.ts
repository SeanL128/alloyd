export type Vendor = "claude" | "codex";
export type UsageWindow = { usedPercent: number; resetsAt: number; minutes?: number }; // minutes: length, when the vendor says
export type VendorUsage = {
  vendor: Vendor;
  windows: UsageWindow[];
  freshnessTs: number; // epoch seconds
  stale?: boolean;
  carried?: boolean; // stale but its window has not reset: still used, as a lower bound
};
export type Verdict = { driver: Vendor | null; reason: string; warn?: string };

const HOT_PERCENT = 80; // a meter at/above this is "hot"

function normalizeResetsAt(value: unknown): number {
  const resetsAt = typeof value === "number"
    ? value
    : typeof value === "string"
      ? Date.parse(value) / 1000
      : 0;
  return Number.isNaN(resetsAt) ? 0 : resetsAt;
}

export function parseClaudeUsage(json: string): VendorUsage {
  const d = JSON.parse(json);
  const rl = d.rate_limits ?? {};
  const windows: UsageWindow[] = [];
  for (const w of Object.values(rl) as any[]) {
    if (w && typeof w.used_percentage === "number") {
      windows.push({ usedPercent: w.used_percentage, resetsAt: normalizeResetsAt(w.resets_at) });
    }
  }
  return { vendor: "claude", windows, freshnessTs: d.ts ?? 0 };
}

export function parseCodexUsage(jsonl: string): VendorUsage {
  // Rollout logs interleave many event types; only some carry rate_limits.
  // The newest such line reflects current usage — walk from the end.
  const lines = jsonl.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec: any;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // tolerate partial/corrupt lines
    }
    const rl = rec?.payload?.rate_limits;
    if (!rl) continue;
    const windows: UsageWindow[] = [];
    for (const w of [rl.primary, rl.secondary]) {
      if (w && typeof w.used_percent === "number") {
        windows.push({
          usedPercent: w.used_percent,
          resetsAt: normalizeResetsAt(w.resets_at),
          ...(typeof w.window_minutes === "number" ? { minutes: w.window_minutes } : {}),
        });
      }
    }
    if (windows.length === 0) continue; // a refused turn ends with a reading that has no numbers
    const t = rec.timestamp ? Date.parse(rec.timestamp) / 1000 : 0;
    const freshnessTs = Number.isNaN(t) ? 0 : t;
    return { vendor: "codex", windows, freshnessTs };
  }
  return { vendor: "codex", windows: [], freshnessTs: 0, stale: true };
}

export type CodexRefusal = { ts: number; until?: number }; // epoch seconds

// The newest turn Codex refused because the plan's usage limit was reached. A
// limit on one model ("your usage limit for <model>") leaves the others usable.
export function parseCodexRefusal(jsonl: string): CodexRefusal | undefined {
  const lines = jsonl.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes("usage_limit_exceeded")) continue;
    let rec: any;
    try {
      rec = JSON.parse(lines[i]!);
    } catch {
      continue;
    }
    const error = rec?.payload?.error;
    if (error?.codex_error_info !== "usage_limit_exceeded" || /usage limit for /i.test(error.message)) continue;
    const ts = Date.parse(rec.timestamp) / 1000;
    if (Number.isNaN(ts)) continue;
    return { ts, until: retryTime(String(error.message ?? ""), ts) };
  }
  return undefined;
}

// Codex prints the reset in local time: "try again at 3:45 PM" on the same day,
// else "try again at Dec 28th, 2026 12:28 AM".
function retryTime(message: string, ts: number): number | undefined {
  const match = /try again at (?:([A-Z][a-z]{2} \d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}:\d{2} [AP]M)/i.exec(message);
  if (!match) return undefined;
  const day = match[1] ? `${match[1]}, ${match[2]}` : new Date(ts * 1000).toDateString();
  const until = Date.parse(`${day} ${match[3]}`) / 1000 + 60; // the message drops the seconds
  return until > ts && until < ts + 8 * 86400 ? until : undefined; // the longest window is a week
}

// A refusal newer than the last reading means Codex is full, whatever that
// reading said: another device may have spent the plan. It ends at the time
// Codex gave; without one, at the next known reset within 5 hours, else after
// an hour. rollResets then reads the window as 0%.
export function applyRefusal(usage: VendorUsage, refusal: CodexRefusal | undefined, now: number): VendorUsage {
  if (!refusal || refusal.ts <= usage.freshnessTs) return usage;
  const next = Math.min(...usage.windows.map((w) => w.resetsAt).filter((t) => t > refusal.ts && t <= refusal.ts + 5 * 3600));
  const until = refusal.until ?? (Number.isFinite(next) ? next : refusal.ts + 3600);
  if (now >= until && usage.windows.length > 0) return usage;
  const same = usage.windows.findIndex((w) => Math.abs(w.resetsAt - until) <= 120);
  const windows = same === -1
    ? [...usage.windows, { usedPercent: 100, resetsAt: until }]
    : usage.windows.map((w, i) => (i === same ? { ...w, usedPercent: 100 } : w));
  return { vendor: usage.vendor, windows, freshnessTs: refusal.ts };
}

export function isStale(ts: number, now: number, ttl: number): boolean {
  return now - ts > ttl;
}

export function known(v: VendorUsage): boolean {
  return !v.stale && v.windows.length > 0;
}

// The binding constraint per vendor is its tightest meter; headroom is what's
// left on that one. Spreading load = keeping the peak fraction of any single
// limit low, so we drive with whichever vendor's tightest meter is emptiest.
export function maxUsed(v: VendorUsage): number {
  return Math.max(...v.windows.map((w) => w.usedPercent));
}

function tightestReset(v: VendorUsage): number {
  const tightest = v.windows.find((w) => w.usedPercent === maxUsed(v));
  return tightest?.resetsAt || Infinity;
}

export function chooseDriver(claude: VendorUsage, codex: VendorUsage): Verdict {
  const cKnown = known(claude);
  const xKnown = known(codex);

  if (!cKnown && !xKnown) {
    return { driver: null, reason: "no fresh live usage data for either vendor" };
  }
  if (cKnown !== xKnown) {
    const winner = cKnown ? claude : codex;
    const other = cKnown ? "codex" : "claude";
    const verdict: Verdict = {
      driver: winner.vendor,
      reason: `${other} usage is stale/unknown; driving with ${winner.vendor} (${Math.round(maxUsed(winner))}% used on its tightest meter)`,
    };
    if (maxUsed(winner) >= HOT_PERCENT) {
      verdict.warn = `${winner.vendor} meter hot (${Math.round(maxUsed(winner))}%) and the other vendor is unknown`;
    }
    return verdict;
  }

  // Both known: more headroom = lower tightest-meter usage. Tie → claude.
  const cUsed = maxUsed(claude);
  const xUsed = maxUsed(codex);
  let driver: Vendor;
  let reason: string;
  if (Math.round(cUsed) === Math.round(xUsed)) {
    const cReset = tightestReset(claude);
    const xReset = tightestReset(codex);
    if (xReset < cReset) {
      driver = "codex";
      reason = "tie → codex resets sooner";
    } else if (cReset < xReset) {
      driver = "claude";
      reason = "tie → claude resets sooner";
    } else {
      driver = "claude";
      reason = "tie on usage and reset → defaulting to claude";
    }
  } else {
    driver = xUsed < cUsed ? "codex" : "claude";
    reason = `claude ${Math.round(cUsed)}% vs codex ${Math.round(xUsed)}% on tightest meter → ${driver} has more headroom`;
  }
  const verdict: Verdict = {
    driver,
    reason,
  };
  if (cUsed >= HOT_PERCENT && xUsed >= HOT_PERCENT) {
    verdict.warn = `both meters hot (claude ${Math.round(cUsed)}%, codex ${Math.round(xUsed)}%) — spreading room is limited`;
  }
  return verdict;
}
